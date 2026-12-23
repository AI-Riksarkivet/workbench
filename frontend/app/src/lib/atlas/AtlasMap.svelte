<script lang="ts">
	/**
	 * AtlasMap — the dataset's embedding map, drawn by the dock's Atlas panel.
	 *
	 * Renders a custom WebGPU point scatter (<GpuScatter>) over Float32Array x/y
	 * for the CURRENT projection space. The renderer draws instanced quads shaded
	 * into round, premultiplied sprites — modern WebGPU only, no legacy fallback.
	 *
	 * The shared cross-filter store fuses into a per-point RGBA buffer (the
	 * shader reads true per-point alpha, so "dim" is just a low alpha — no
	 * reserved colour slot, no 256-category cap). Bidirectional:
	 *
	 *   • search/filter → `crossFilter.filteredIds` dims non-matching points;
	 *   • lasso/cluster on the map → `crossFilter.selectedIds` fills the table
	 *     (via the page) and can seed a search.
	 *
	 * Everything is read from the viewer's atlas doors as the person (`#lib/api/atlas.api.ts`): the
	 * points by their ETag, which spaces are built, and the rows of a selection or a clicked point by
	 * their stable row id.
	 */
	import { observeSize } from '#lib/element-size.ts';
	import GpuScatter, { type Pointed } from './gpu-scatter.svelte';
	import type { NearMarks } from './atlas-spokes.pipeline.ts';
	import { program as dotProgram } from './atlas-points.pipeline.ts';
	import { compileAhead } from '#lib/gpu/core/pipelines.ts';
	import {
		ChunkReader,
		overlaps,
		Rows,
		type AtlasAssembly,
		type AtlasPoints,
		type AtlasSpace,
		type Box,
		type ChunkRef,
		type Hit,
	} from '@workbench/explorer-api';
	import { untrack } from 'svelte';
	import { atlasChunk, atlasManifest, atlasRows, atlasStatus } from '#lib/api/atlas.api.ts';
	import { isVersionGone } from '#lib/api/version-gone.svelte.ts';
	import { failureText, refusesRequest, statusOf } from '#lib/failure.ts';
	import { NOTE } from '#lib/gpu/over-canvas.ts';
	import { themeRgba } from '#lib/gpu/theme-colours.svelte.ts';
	import { itemName } from '#lib/item-name.ts';
	import { clusterNames, groupPlaces, type GroupName, type MapName } from './atlas-names.ts';
	import { DENSITY_FROM } from './atlas-look.ts';
	import ReadFailure from '#lib/dock/ReadFailure.svelte';
	import {
		crossFilter,
		buildKeyIndex,
		hitKey,
		KeyIndex,
		hiddenCodesOf,
		hiddenLabelOf,
		type ColorBy,
	} from './cross-filter.svelte.ts';
	import { gpuUnsupportedReason } from '#lib/gpu/gpu-support.ts';
	import { activeView } from '@workbench/explorer-api/descriptor';
	import { addToGrid, buildGrid, nearestIndex, type SpatialGrid } from './atlas-grid.ts';
	import {
		ATLAS_PALETTE,
		NOISE_ALPHA,
		DIM_ALPHA,
		hexToRgb,
		buildHuePalette,
		type Rgb,
	} from './atlas-colors.ts';
	import { indicesInPolygon, type Pt } from './atlas-geometry.ts';
	import {
		indicesInCells,
		itemKey,
		pointItem,
		thumbSource,
		type ThumbPlacement,
	} from './atlas-thumbs.ts';
	import type { ThumbsInput } from './atlas-thumb-loader.ts';
	/** The picture under the cursor: its point, and how many points it stands for. */
	type PictureHit = { index: number; count: number };
	/** Whether a data position lies in a cell whose dots are left out under its picture. */
	type Covered = (x: number, y: number) => boolean;
	import { mediaLinks } from '#lib/api/media.api.ts';
	import AtlasTooltip from './AtlasTooltip.svelte';
	import AtlasLegend from './AtlasLegend.svelte';
	import {
		visibleIds,
		buildClusterLegend,
		clusterStats as buildClusterStats,
		buildCategoryLegend,
		channelLabel,
		categoryTitle as deriveCategoryTitle,
		type CategoryChannel,
		type ClusterRanking,
	} from './atlas-legend.ts';
	// The canvas is this component's own WebGPU renderer; only the overlay CONTROLS
	// use the shared design system, so the map chrome matches the rest of the estate.
	import { Button } from '@ui-kit/core/button';
	import type { SelectOption } from '@ui-kit/core/select';
	import { Spinner } from '@ui-kit/core/spinner';
	import { appearance } from '@ui-kit/core/appearance';
	import { bothCuts, counted, selectionListed } from '#lib/dock/panel-footer.ts';
	import { MAP_ROWS_MAX } from '#lib/explore/explore.svelte.ts';
	import { SEND_TASK_CAP } from '#lib/explore/send.ts';
	import { LEGEND_BESIDE_PX, type AtlasMapState, type AtlasTool } from './atlas-tools.ts';

	let {
		active = null,
		onopen,
		centreOn = null,
		onCentred,
		onSeedSearch,
		onSelectionHits,
		mode = $bindable('lasso'),
		pointSize = $bindable(0),
		filterAlpha = $bindable(DIM_ALPHA),
		legendOpen = $bindable(false),
		onstate,
	}: {
		/** The item open, whose point is ringed and named. */
		active?: Hit | null;
		/** Told the item of a point pressed, once it is read. */
		onopen: (hit: Hit) => void;
		/** A row the map centres its camera on once its point is in (`key` as `hitKey` makes it), numbered so each
		 *  request moves the camera once: the row a link opened. */
		centreOn?: { key: string; seq: number } | null;
		/** Told the request is done: the camera was moved for it, or it will not be (the person moved the camera
		 *  first, or a whole space's points all arrived without the row's). */
		onCentred?: (seq: number) => void;
		/** Promote the current map selection to a search (by stable `_rowid`). */
		onSeedSearch?: (rowids: number[]) => void;
		/** Surface the lasso/box selection's hits to the page (drives HitTable). */
		onSelectionHits?: (hits: Rows, total: number) => void;
		/** What a drag does: the panel's toolbar sets it (`AtlasTools.svelte`), as it does the three below. */
		mode?: AtlasTool;
		/** The points' size, 0 for the map's own. */
		pointSize?: number;
		/** How visible the points a search or a selection leaves out are, 0 to 160. */
		filterAlpha?: number;
		/** Whether the legend shows on a narrow map, where it is a toggle (always shown when wide). */
		legendOpen?: boolean;
		/** Told what the panel's toolbar and footer say of the map, as a value, each time it changes; null once the map
		 *  is gone. */
		onstate?: (state: AtlasMapState | null) => void;
	} = $props();

	// The dataset descriptor — every space/channel/identity read routes through
	// it, so the map names no corpus column. Loaded by the root layout before any
	// route renders, so it's resolved here.
	const view = activeView();

	// The WebGPU scatter reads TRUE per-point alpha, so the old 256-slot /
	// categoryColors palette (and its grey-padding monochrome bug) is gone: we
	// build a per-point RGBA buffer directly. We still bound the number of
	// DISTINCT cluster/language hues only to keep the legend sane.
	const MAX_DISTINCT = 512;

	/** What the map's last read threw, said by `ReadFailure`; null while none failed. */
	let error = $state.raw<unknown>(null);
	let loading = $state(true);
	let pts = $state.raw<AtlasPoints | null>(null);
	let x = $state.raw<Float32Array | null>(null); // decoded f32 coords (CPU math)
	let y = $state.raw<Float32Array | null>(null);
	let xBits = $state.raw<Uint16Array | null>(null); // raw f16 bits (GPU vertex data)
	let yBits = $state.raw<Uint16Array | null>(null);
	// Data extent computed from the decoded f32 x/y (same source the grid uses) so
	// GpuScatter's camera fit matches the rendered f16 positions.
	// The toolbar and the footer are the panel's, above and below the canvas, so the points keep only a margin from
	// its edges: an overlay's edge (12 px, `top-3`) and 8 px clear of it, so no point is fitted against a border.
	const OVERLAY_EDGE = 12;
	const OVERLAY_CLEAR = 8;
	const fitInsets = {
		top: OVERLAY_EDGE + OVERLAY_CLEAR,
		right: OVERLAY_EDGE + OVERLAY_CLEAR,
		bottom: OVERLAY_EDGE + OVERLAY_CLEAR,
		left: OVERLAY_EDGE + OVERLAY_CLEAR,
	};
	let fitBounds = $state.raw<{ minX: number; minY: number; maxX: number; maxY: number }>({
		minX: 0,
		minY: 0,
		maxX: 1,
		maxY: 1,
	});
	let grid = $state.raw<SpatialGrid | null>(null); // uniform bucket index for hover

	// Derived straight from the store — the selection is also cleared OUTSIDE this
	// component (routes/+page, the workflow Atlas modal), so a manual copy desyncs.
	const selectionCount = $derived(crossFilter.selectedIds.size);
	/** The rows of what is selected: being read, or why they could not be. */
	let rowsReading = $state(false);
	let rowsError = $state.raw<unknown>(null);
	/** Numbers their reads, so an answer a later selection overtook is dropped. */
	let rowsSeq = 0;
	/** The point pressed whose item is being read, ringed at once, and why it could not be; null once it is open. */
	let opening = $state.raw<{ point: number; error: unknown } | null>(null);
	// Opened from elsewhere meanwhile, that is the item the reader is at.
	$effect(() => {
		void active;
		opening = null;
	});

	// hover popover
	let hoverIndex = $state<number | null>(null);
	/** How many points the picture under the cursor stands for (1 over a dot). */
	let hoverStandsFor = $state(1);
	let hoverAt = $state.raw<Pointed['at']>({ x: 0, y: 0 });

	// scatter size
	let mapW = $state(0);
	const legendBeside = $derived(mapW >= LEGEND_BESIDE_PX);
	let mapH = $state(0);

	// theme follows the app's theme button (toggles `.dark` on <html>)
	const isDark = $derived(appearance.dark);

	// Spatial-grid hover picking (`buildGrid`/`nearestIndex`) lives in ./atlas-grid;
	// lasso geometry in ./atlas-geometry; colour math in ./atlas-colors — all pure.

	// ── find a space's points, then fetch the chunks in view ─────────────────
	/** The chunks of the space shown, read as the view needs them (`docs/design/data-path.md` §8). */
	let reader: ChunkReader | null = null;
	/** The box of data the canvas shows, as the scatter last told it; null before it has drawn. */
	let viewBox = $state.raw<Box | null>(null);
	/** The universe (dataset and space) the camera was last fitted to. */
	let fittedUniverse: string | null = null;
	/** Which load is current: a load superseded while it waited lets go of everything it started. */
	let loadSeq = 0;
	/** The ranges of points that arrived since they were last shown, shown together in the next task. A task, not an
	 *  animation frame: a frame waits on the one before it, and the map's first frame (its pipelines built) took 1 to 2.6 s
	 *  on SwiftShader under load (measured 2026-12-06, `docs/PERFORMANCE.md` § #79), so points in hand waited on it. */
	let arrivedRanges: [number, number][] = [];
	let arrivalTask: ReturnType<typeof setTimeout> | null = null;
	/** The least time between two showings of a whole space's arrived points, and when they were last shown. Each showing
	 *  recolours and re-flags every point held (a million in a space read whole, about 150 ms on the scale reading's
	 *  machine, `docs/PERFORMANCE.md` § The data path at scale), so chunks arriving one at a time are shown a few at once.
	 *  A sampled space holds few points and is shown one chunk a task, however many landed together (from the browser's
	 *  cache they land at once: eleven chunks of the scale reading's 10M keyed and written in one task of 88 ms), so no
	 *  showing grows past one chunk's work. */
	const ARRIVALS_EVERY_MS = 250;
	let lastArrivalShown = Number.NEGATIVE_INFINITY;
	/** The ranges the scatter writes to its buffers alone, numbered so each arrival is written once. */
	let arrivals = $state.raw<{ seq: number; ranges: readonly (readonly [number, number])[] } | null>(
		null,
	);

	/** The runs of points the scatter draws, `[from, to)` in order: those arrived, none of the rest. */
	let spans = $state.raw<[number, number][] | null>(null);
	/** Whether the camera's extent is what the points arrived so far bound (a manifest with no boxes), refitted to as
	 *  more arrive until the reader moves it. */
	let fitGrows = $state(false);
	/** When the read behind what the map shows began: a space's load (its manifest, then its chunks), or the first
	 *  fetch of chunks a moved view wants, kept until the last of those arrives and is shown; null while none is out.
	 *  `readMs` is how long that read took to the latest arrival shown, for the panel's footer. */
	let askedAt: number | null = null;
	/** The chunk fetches in flight: the read is over when none is and every arrival is shown. */
	let fetching = 0;
	let readMs = $state<number | null>(null);
	/** How many points the space holds, where it is drawn from its sample: the rows the sample was drawn from. */
	let sampledOf = $state<number | null>(null);
	/** The pause after the view moves before a sampled space's detail follows it: a pan or a zoom is many views in a row,
	 *  and only where it comes to rest is filled in. */
	const DETAIL_SETTLE_MS = 200;
	let detailTask: ReturnType<typeof setTimeout> | null = null;

	/** The runs of `loaded`'s set entries; null (every point) when the points carry no such mask. */
	function spansOf(loaded: Uint8Array | undefined): [number, number][] | null {
		if (!loaded) return null;
		const runs: [number, number][] = [];
		for (let i = 0; i < loaded.length; i++) {
			if (!loaded[i]) continue;
			const last = runs.at(-1);
			if (last && last[1] === i) last[1] = i + 1;
			else runs.push([i, i + 1]);
		}
		return runs;
	}

	/** `runs` with `ranges` added, in order, touching runs made one: as many runs as the chunks, not the points. */
	function withRanges(runs: [number, number][], ranges: [number, number][]): [number, number][] {
		const all = [...runs, ...ranges].sort((a, b) => a[0] - b[0]);
		const merged: [number, number][] = [];
		for (const [from, to] of all) {
			const last = merged.at(-1);
			if (last && from <= last[1]) last[1] = Math.max(last[1], to);
			else merged.push([from, to]);
		}
		return merged;
	}

	/** Show the space's points as they stand (`p`, its arrays sized to every point), indexed afresh for the hover and
	 *  the cross-filter: the same universe keeps its selection, its filter and what is hidden. */
	function show(assembly: AtlasAssembly, universe: string, bounds: Box): void {
		const p = assembly.points();
		pts = p;
		x = p.x;
		y = p.y;
		xBits = p.xBits;
		yBits = p.yBits;
		arrivals = null;
		spans = spansOf(p.loaded);
		grid = buildGrid(p.x, p.y, bounds);
		// Only the points held are keyed: a point not yet arrived has no identity.
		const keys = new KeyIndex();
		for (const [from, to] of spans ?? [[0, p.doc.length]]) keys.add(p, from, to);
		crossFilter.resetForSpace(keys, universe, assembly);
	}

	/** Show the points of `ranges`, which just arrived: only they are bucketed for the hover, keyed for the
	 *  cross-filter and written to the GPU; what the rest of the map derives from the points is read again once. */
	function showArrived(
		assembly: AtlasAssembly,
		universe: string,
		ranges: [number, number][],
	): void {
		const p = assembly.points();
		const keys = crossFilter.keyToIndex;
		// Where the extent grows with the points, the hover's buckets are laid over it afresh when it does: the points
		// bound most of it once the first chunks are in, so it is laid again while few have arrived.
		const grown = fitGrows && !sameBox(assembly.box, fitBounds);
		if (grown) fitBounds = assembly.box;
		for (const [from, to] of ranges) {
			if (grid && !grown) addToGrid(grid, p.x, p.y, from, to);
			keys.add(p, from, to);
		}
		if (grown) grid = buildGrid(p.x, p.y, fitBounds);
		arrivals = { seq: (arrivals?.seq ?? 0) + 1, ranges };
		// A sampled space hides the sample points a chunk holds, so its runs are read again from what is drawn (a few
		// hundred thousand flags at most); a whole one only gains runs.
		spans = assembly.sampled ? spansOf(p.loaded) : withRanges(spans ?? [], ranges);
		pts = p;
		x = p.x;
		y = p.y;
		xBits = p.xBits;
		yBits = p.yBits;
		crossFilter.resetForSpace(keys, universe, assembly);
	}

	/** Whether a chunk lies in the view (every chunk, before the canvas has told its view). */
	function inView(ref: ChunkRef): boolean {
		const box = viewBox;
		return box === null || ref.box === null || overlaps(ref.box, box);
	}

	/** The assembly the map shows, while it shows one, and its universe (dataset and space). */
	let shown: AtlasAssembly | null = null;
	let shownUniverse = '';

	/** A sampled space follows the view: the chunks it no longer wants are let go (their room given back, their sample
	 *  points drawn again), and those it wants are read, from the store or the browser's cache where they were before. */
	function followView(assembly: AtlasAssembly, next: ChunkReader, universe: string): void {
		const wanted = assembly.wanted(viewBox);
		const freed: [number, number][] = [];
		for (const id of assembly.held()) {
			if (wanted.has(id)) continue;
			const range = assembly.release(id);
			next.release(id);
			if (range) {
				const p = assembly.points();
				const restored = new Map<string, number>();
				for (const i of assembly.samplePoints(id)) buildKeyIndex(p, i, i + 1, restored);
				crossFilter.forgetRange(range[0], range[1], restored);
				freed.push(range);
			}
		}
		if (freed.length > 0) showHeld(assembly, universe);
		next.want((ref) => wanted.has(ref.id));
	}

	/** Show a sampled space's points as they stand after chunks were let go: the runs drawn and the hover's buckets read
	 *  again from what is held (at most the sample and the detail, a few hundred thousand points). */
	function showHeld(assembly: AtlasAssembly, universe: string): void {
		const p = assembly.points();
		pts = p;
		x = p.x;
		y = p.y;
		xBits = p.xBits;
		yBits = p.yBits;
		spans = spansOf(p.loaded);
		grid = buildGrid(p.x, p.y, assembly.box);
		crossFilter.resetForSpace(crossFilter.keyToIndex, universe, assembly);
	}

	const sameBox = (a: Box, b: Box): boolean =>
		a.minX === b.minX && a.minY === b.minY && a.maxX === b.maxX && a.maxY === b.maxY;

	/** Whether a failure is the viewer's 404 for a chunk its table no longer lists. */
	const isGone = (e: unknown): boolean =>
		typeof e === 'object' && e !== null && (e as { status?: unknown }).status === 404;

	/** Load `space`'s manifest, then its chunks in view; `again` reads the manifest afresh (a retry, or a chunk the
	 *  table no longer lists), never reusing the answer it had. */
	async function load(space: AtlasSpace, again = false, refound = false): Promise<void> {
		const seq = ++loadSeq;
		askedAt = performance.now();
		// The dot pipeline compiles while the reads below wait, not in the frame that first draws (`pipelines.ts`).
		compileAhead(dotProgram);
		// Finding a shown space's chunks again keeps the map (and its camera) on screen meanwhile.
		if (!refound) loading = true;
		error = null;
		reader?.dispose();
		reader = null;
		shown = null;
		if (arrivalTask !== null) clearTimeout(arrivalTask);
		arrivalTask = null;
		if (detailTask !== null) clearTimeout(detailTask);
		detailTask = null;
		arrivedRanges = [];
		try {
			const read = atlasManifest({ dataset: view.id, space });
			if (again) await read.refresh().catch(() => {});
			const assembly = await read;
			// Its decoding (the manifest, the sample) and the first showing are tasks apart, so no one frame holds both:
			// measured on the scale reading's 10M, one task of 112 ms, 50 of them decoding and 35 showing.
			await new Promise((resolve) => setTimeout(resolve, 0));
			// A later load started while this one waited: it owns the map.
			if (seq !== loadSeq) return;
			const universe = `${view.id}\u0000${space}`;
			// The extent is the manifest's where its chunks have boxes (a table with zone maps of the space), so the camera
			// is fitted once, before any point arrives; else the sample's, or what the points bound as they arrive, refitted
			// to until the reader moves the camera. The same universe found afresh leaves the camera where the reader put it.
			const box = assembly.box;
			const grows = assembly.manifest.box === null && !assembly.sampled;
			if (universe !== fittedUniverse || (!grows && !sameBox(box, fitBounds))) {
				fitBounds = box;
				fittedUniverse = universe;
			}
			fitGrows = grows;
			show(assembly, universe, box);
			if (askedAt !== null) readMs = performance.now() - askedAt;
			sampledOf = assembly.sampled ? assembly.manifest.count : null;
			// A selection the same points kept is listed again; a new universe starts with none.
			if (crossFilter.hasSelection) void loadTableForIndices([...crossFilter.selectedIds]);
			else onSelectionHits?.(Rows.empty(), 0);
			const fetchChunk = atlasChunk(view.id, space);
			const next = new ChunkReader(
				'atlas-chunk',
				assembly.manifest.chunks,
				// The read is timed from the first fetch it starts, not from when the view moved: a pan that wants no new
				// chunk starts no read, and one that does is timed from its first fetch to its last arrival shown.
				async (ref, signal) => {
					askedAt ??= performance.now();
					fetching += 1;
					try {
						return await fetchChunk(ref, signal);
					} finally {
						fetching -= 1;
					}
				},
				(ref, entry) => {
					if (reader !== next) return;
					let range: [number, number] | null;
					try {
						range = assembly.add(ref, entry);
					} catch (e) {
						error = e;
						return;
					}
					// Its values are the assembly's now: the entry is the store's to evict, and the chunk is not read again while
					// the assembly holds it.
					if (!assembly.sampled) next.release(ref.id);
					if (range === null) {
						// A chunk written nowhere (every slot held by chunks the view still wants) gives its entry back, so the
						// reader asks for it again when the view next wants it.
						if (assembly.sampled && !assembly.has(ref.id)) next.release(ref.id);
						return;
					}
					arrivedRanges.push(range);
					// A whole space's chunks landing before the next task are shown together, and at most every
					// ARRIVALS_EVERY_MS: each showing recolours every point held, so chunks that arrive one at a time are not
					// each paid for. A sampled space's are shown one a task.
					const showNext = (): void => {
						arrivalTask = null;
						const ranges = assembly.sampled ? arrivedRanges.splice(0, 1) : arrivedRanges.splice(0);
						if (reader !== next || ranges.length === 0) return;
						lastArrivalShown = performance.now();
						showArrived(assembly, universe, ranges);
						if (askedAt !== null) readMs = lastArrivalShown - askedAt;
						if (arrivedRanges.length > 0) arrivalTask = setTimeout(showNext, 0);
						else if (fetching === 0) askedAt = null;
					};
					arrivalTask ??= setTimeout(
						showNext,
						assembly.sampled
							? 0
							: Math.max(0, lastArrivalShown + ARRIVALS_EVERY_MS - performance.now()),
					);
				},
				(_ref, e) => {
					if (reader !== next) return;
					// The table changed since its manifest was read: find its chunks again, once.
					if (isGone(e) && !refound) void load(space, true, true);
					else error = e;
				},
				{ has: (id) => assembly.has(id) },
			);
			reader = next;
			shown = assembly;
			shownUniverse = universe;
			if (assembly.sampled) followView(assembly, next, universe);
			else next.want(inView);
			// A space whose view wants no chunk is read whole with its manifest.
			if (fetching === 0) askedAt = null;
		} catch (e) {
			if (seq !== loadSeq) return;
			pts = null;
			sampledOf = null;
			x = null;
			y = null;
			xBits = null;
			yBits = null;
			grid = null;
			error = e;
		} finally {
			if (seq === loadSeq) loading = false;
		}
	}

	// The view moved: the chunks it now holds are fetched, and those that left it are given up while in flight; a
	// sampled space's detail follows once the view comes to rest.
	$effect(() => {
		void viewBox;
		untrack(() => {
			const assembly = shown;
			const next = reader;
			if (!assembly || !next) return;
			if (!assembly.sampled) {
				next.want(inView);
				return;
			}
			if (detailTask !== null) clearTimeout(detailTask);
			const universe = shownUniverse;
			detailTask = setTimeout(() => {
				detailTask = null;
				if (reader === next && shown === assembly) followView(assembly, next, universe);
			}, DETAIL_SETTLE_MS);
		});
	});
	$effect(() => () => {
		// A load still waiting when the map goes starts nothing after it.
		loadSeq += 1;
		reader?.dispose();
		reader = null;
		shown = null;
		if (arrivalTask !== null) clearTimeout(arrivalTask);
		if (detailTask !== null) clearTimeout(detailTask);
	});

	// Keep the shown space valid for THIS dataset: if the persisted/default space
	// isn't one the descriptor declares, fall back to the first declared space.
	$effect(() => {
		const spaces = view.atlasSpaces;
		if (spaces.length > 0 && !spaces.some((s) => s.name === crossFilter.space)) {
			crossFilter.setSpace(spaces[0]!.name);
		}
	});

	// Whether this dataset declares any atlas spaces at all. When it doesn't
	// (e.g. a corpus with no projections), the whole view degrades to an empty
	// state and NEVER fetches /api/atlas/* — no spurious 404s.
	const hasAtlas = $derived(view.atlasSpaces.length > 0);

	// The space to read: the chosen one when this dataset declares it, else its first. The store's
	// choice may be another dataset's (or the default) until the effect above corrects it, and the viewer
	// refuses a space the dataset does not declare.
	const space = $derived(
		view.atlasSpaces.some((s) => s.name === crossFilter.space)
			? crossFilter.space
			: (view.atlasSpaces[0]?.name ?? crossFilter.space),
	);

	// Which declared spaces are built (their x column holds rows), read before any points: it gates each
	// space's tab, and a space with nothing projected is the map's empty state, with no points asked for.
	const status = $derived(hasAtlas ? atlasStatus({ dataset: view.id, space }) : null);
	const builtSpaces = $derived<Record<string, boolean>>(status?.current?.spaces ?? {});
	/** Whether the space shown has nothing projected yet; undefined while the status is read. */
	const unbuilt = $derived(
		status?.current ? !(status.current.spaces?.[space] ?? status.current.projected) : undefined,
	);

	// Can this browser draw the map at all? Probed once per page, and BEFORE any projection is fetched.
	// `undefined` = not probed yet, `null` = supported, a string = the reason it is not. The three states
	// are distinct on purpose: treating "not yet known" as "supported" would fetch on the first tick and
	// defeat the gate, and treating it as "unsupported" would flash an error on every load.
	let gpuReason = $state<string | null | undefined>(undefined);
	void gpuUnsupportedReason().then((reason) => (gpuReason = reason));

	// Load whenever the chosen space changes (initial mount + Text/Visual toggle).
	$effect(() => {
		const shown = space;
		if (!hasAtlas) return;
		// The projection is 6.6 MB and the renderer is WebGPU-only with no fallback, so on a browser that
		// cannot run it every one of those bytes buys a red error message. Measured before this gate
		// existed: 31.8 MiB across four toggles, all of it discarded. Wait for the probe rather than
		// racing it — `undefined` means we do not yet know, and guessing costs a download.
		if (gpuReason !== null) return;
		if (unbuilt !== false) return;
		void load(shown);
	});

	export async function switchSpace(space: AtlasSpace): Promise<void> {
		if (space === crossFilter.space) return;
		if (spaceTabs.find((t) => t.value === space)?.disabled) return; // gated until built
		crossFilter.setSpace(space);
	}

	// Colour math (hexToRgb / hueRgb / hueCss / buildHuePalette) is in
	// ./atlas-colors; the derived swatch/point colours below pass the live theme.
	const NOISE_RGB = $derived(hexToRgb((isDark ? ATLAS_PALETTE.dark : ATLAS_PALETTE.light).noise));
	const OTHER_RGB = $derived(hexToRgb((isDark ? ATLAS_PALETTE.dark : ATLAS_PALETTE.light).other));
	/** Every point's colour where none is chosen: the person's accent. */
	const ACCENT_RGB = $derived.by((): Rgb => {
		const [r, g, b] = themeRgba('--primary', '#6a7fd4');
		return { r: Math.round(r * 255), g: Math.round(g * 255), b: Math.round(b * 255) };
	});
	/**
	 * THEME-INDEPENDENT size ranking. `slotOf` maps clusterId → its dense rank
	 * (0..distinct-1, or -1 for the small-cluster tail beyond MAX_DISTINCT).
	 * `distinct` is how many distinct cluster hues we emit.
	 */
	const clusterRanking = $derived.by((): ClusterRanking | null => {
		const cl = pts?.cluster;
		if (!cl) return null;
		const counts = new Map<number, number>();
		for (const c of cl) if (c >= 0) counts.set(c, (counts.get(c) ?? 0) + 1);
		const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
		const distinct = Math.min(ranked.length, MAX_DISTINCT);
		const slotOf = new Map<number, number>();
		ranked.forEach(([id], rank) => slotOf.set(id, rank < MAX_DISTINCT ? rank : -1));
		return { slotOf, distinct };
	});

	/** The factorized (codes, labels) pair backing a categorical colour mode — a
	 *  declared atlas channel read by name from `points.channels`. `cluster`/`none`
	 *  are NOT channels (cluster carries its own noise/#id/hide semantics). */
	function channelFor(p: AtlasPoints | null, mode: ColorBy): CategoryChannel | null {
		if (!p || mode === 'cluster' || mode === 'none') return null;
		return p.channels[mode] ?? null;
	}

	// Membership state enum bytes (must match the WGSL fragment + the old alphaFor
	// priority): 0=NORMAL (full), 1=NOISE (noiseAlpha), 2=DIMMED (filterAlpha),
	// 3=HIDDEN (discard). DIMMED outranks NOISE — a filtered-out/unselected noise
	// point dims to filterAlpha, exactly as the old alphaFor did.
	const ST_NORMAL = 0;
	const ST_NOISE = 1;
	const ST_DIMMED = 2;
	const ST_HIDDEN = 3;

	/**
	 * Per-point base RGB hue (length 3*count) — the category colour ONLY, no
	 * alpha. The shader applies the state-derived alpha. Rebuilt only when the
	 * HUE changes: colorBy / theme (isDark) / space (pts) / clusterRanking — NOT
	 * on the filterAlpha slider, NOT on selection. (hidden points are handled by
	 * the state buffer, so `hidden` is intentionally not a dep here.)
	 */
	const baseRgb = $derived.by((): Uint8Array | null => {
		const p = pts;
		if (!p) return null;
		const n = p.count;
		const colorBy = crossFilter.colorBy;
		const buf = new Uint8Array(n * 3);

		const write = (i: number, col: Rgb): void => {
			const o = i * 3;
			buf[o] = col.r;
			buf[o + 1] = col.g;
			buf[o + 2] = col.b;
		};

		if (colorBy === 'cluster' && p.cluster) {
			const r = clusterRanking;
			if (!r) return null;
			const { slotOf, distinct } = r;
			const palette = buildHuePalette(distinct, isDark); // distinct hues once, not per point
			const cl = p.cluster;
			const noise = NOISE_RGB;
			const other = OTHER_RGB;
			for (let i = 0; i < n; i++) {
				const c = cl[i]!;
				if (c < 0) {
					write(i, noise);
				} else {
					const rank = slotOf.get(c) ?? -1;
					write(i, rank < 0 ? other : palette[rank]!);
				}
			}
			return buf;
		}

		const channel = channelFor(p, colorBy);
		if (channel) {
			const { codes, labels } = channel;
			const distinct = Math.min(MAX_DISTINCT, labels.length);
			const palette = buildHuePalette(distinct, isDark); // distinct hues once, not per point
			const other = OTHER_RGB;
			const noise = NOISE_RGB;
			for (let i = 0; i < n; i++) {
				const code = codes[i] ?? 0;
				const empty = (labels[code] ?? '') === ''; // unclustered/noise → muted grey
				write(i, empty ? noise : code < distinct ? palette[code]! : other);
			}
			return buf;
		}

		// colorBy === 'none' (or the channel's data is absent): one accent hue.
		const accent = ACCENT_RGB;
		for (let i = 0; i < n; i++) write(i, accent);
		return buf;
	});

	/**
	 * Per-point membership state (length count, 1 byte/point). Rebuilt only on
	 * filteredIds / selectedIds / hidden / colorBy / space change — NOT on the
	 * filterAlpha slider (a uniform) and NOT on theme. This is the buffer a
	 * selection/filter change re-uploads (8× smaller than the old RGBA).
	 */
	/** The labels of the colour mode shown: a channel's, or null for the clusters (a cluster's id is its label). */
	const modeLabels = $derived(
		crossFilter.colorBy === 'cluster' ? null : (channelFor(pts, crossFilter.colorBy)?.labels ?? []),
	);
	/** The codes of the categories hidden in the colour mode shown: a hidden category is kept by its label
	 *  (`cross-filter.svelte.ts`), and its code is this assembly's. */
	const hiddenCodes = $derived(hiddenCodesOf(crossFilter.hidden, modeLabels));

	const memberState = $derived.by((): Uint8Array | null => {
		const p = pts;
		if (!p) return null;
		const n = p.count;
		const colorBy = crossFilter.colorBy;
		const buf = new Uint8Array(n);

		// Read both cross-filter Sets once (tracks them as deps + avoids 145k method
		// calls). A point EXCLUDED by either the search filter or the lasso/cluster
		// selection becomes DIMMED (the shader applies the slider's filterAlpha).
		const fIds = crossFilter.filteredIds;
		const sel = crossFilter.selectedIds;
		const selActive = sel.size > 0;
		const hidden = hiddenCodes;

		// Cluster mode: noise (c<0) shares one hide key (-1); clusters use their id.
		if (colorBy === 'cluster' && p.cluster) {
			const cl = p.cluster;
			for (let i = 0; i < n; i++) {
				const c = cl[i]!;
				if (hidden.has(c < 0 ? -1 : c)) {
					buf[i] = ST_HIDDEN;
					continue;
				}
				if ((fIds !== null && !fIds.has(i)) || (selActive && !sel.has(i))) buf[i] = ST_DIMMED;
				else if (c < 0) buf[i] = ST_NOISE;
				else buf[i] = ST_NORMAL;
			}
			return buf;
		}

		const channel = channelFor(p, colorBy);
		if (channel) {
			const { codes, labels } = channel;
			for (let i = 0; i < n; i++) {
				const code = codes[i] ?? 0;
				if (hidden.has(code)) {
					buf[i] = ST_HIDDEN;
					continue;
				}
				if ((fIds !== null && !fIds.has(i)) || (selActive && !sel.has(i))) buf[i] = ST_DIMMED;
				else if ((labels[code] ?? '') === '') buf[i] = ST_NOISE; // empty label → muted
				else buf[i] = ST_NORMAL;
			}
			return buf;
		}

		// colorBy === 'none': no noise/hidden semantics — only the dim membership.
		for (let i = 0; i < n; i++) {
			buf[i] =
				(fIds !== null && !fIds.has(i)) || (selActive && !sel.has(i)) ? ST_DIMMED : ST_NORMAL;
		}
		return buf;
	});

	/** The listed neighbours' points and their item's (`crossFilter.near`), nearest first, those that have arrived. */
	const nearPoints = $derived.by((): { of: number | null; at: number[] } | null => {
		const near = crossFilter.near;
		// The positions first, as `activeMark` reads them: they say the index may hold a point now.
		if (near === null || !x || !y) return null;
		const at = (key: string): number | null => crossFilter.keyToIndex.get(key) ?? null;
		return { of: at(near.of), at: near.keys.map(at).filter((i) => i !== null) };
	});
	/** What the scatter draws each point as: while an item's neighbours are listed, they and it alone are lit. */
	const pointState = $derived.by((): Uint8Array | null => {
		const near = nearPoints;
		if (memberState === null || near === null) return memberState;
		const lit = new Set([near.of, ...near.at]);
		return memberState.map((state, i) =>
			state === ST_HIDDEN ? ST_HIDDEN : lit.has(i) ? ST_NORMAL : ST_DIMMED,
		);
	});

	/** How many of the space's points have arrived (a sum over the drawn runs): all of them once every chunk in view
	 *  has. */
	const arrived = $derived(
		spans ? spans.reduce((n, [from, to]) => n + to - from, 0) : (pts?.count ?? 0),
	);

	// ── the regions' names and the marked points ─────────────────────────────
	/** What each cluster is called: its topic, where the space declares a `topic` channel and the cluster's points agree
	 *  on one, else its number (`atlas-names.ts`). The legend and the hover card say the same. */
	const clusterCalled = $derived(
		pts?.cluster
			? clusterNames(pts.cluster, pts.channels['topic'] ?? null)
			: new Map<number, GroupName>(),
	);
	/** Each colour group's name at the middle of its points: a cluster's, or a channel's value. */
	const mapNames = $derived.by((): MapName[] => {
		const [p, xs, ys, rgb] = [pts, x, y, baseRgb];
		if (!p || !xs || !ys || !rgb) return [];
		const channel = channelFor(p, crossFilter.colorBy);
		const codes = crossFilter.colorBy === 'cluster' ? p.cluster : channel?.codes;
		if (!codes) return [];
		return [...groupPlaces(codes, xs, ys, p.loaded ?? null)].flatMap(([code, place]) => {
			const called = channel
				? { text: channel.labels[code] ?? '', number: null }
				: clusterCalled.get(code);
			const i = place.first;
			if (!called || called.text === '' || hiddenCodes.has(code)) return [];
			return [{ ...place, ...called, rgb: [rgb[i * 3]!, rgb[i * 3 + 1]!, rgb[i * 3 + 2]!] }];
		});
	});
	/** The point `i` as the scatter marks it. */
	const markAt = (i: number): { x: number; y: number; rgb: [number, number, number] } | null => {
		const [mx, my] = [x?.[i], y?.[i]];
		if (mx === undefined || my === undefined || !baseRgb) return null;
		return { x: mx, y: my, rgb: [baseRgb[i * 3]!, baseRgb[i * 3 + 1]!, baseRgb[i * 3 + 2]!] };
	};
	/** The neighbours' marks, each fainter than the one nearer, and the point they are joined to. */
	const nearMarks = $derived.by((): NearMarks | null => {
		const near = nearPoints;
		const states = pointState;
		if (near === null || states === null) return null;
		const last = Math.max(1, near.at.length - 1);
		const marks = near.at.flatMap((i, rank) => {
			const mark = states[i] === ST_HIDDEN ? null : markAt(i);
			return mark === null ? [] : [{ ...mark, strength: 1 - (0.65 * rank) / last }];
		});
		return { of: near.of === null ? null : markAt(near.of), marks };
	});
	const hoveredMark = $derived(hoverIndex === null ? null : markAt(hoverIndex));

	// ── pictures (#45) ────────────────────────────────────────────────────────
	/** What this dataset's points are drawn with when the switch is on, or why they cannot be. */
	const pictures = $derived(thumbSource(view));
	/** Whether the switch is on: only for a dataset that has pictures to show. */
	const picturesOn = $derived(pictures.role !== null && crossFilter.picturesOn(view.id));
	/** The scatter's input while the switch is on: each point's picture is read from what the points carry. */
	const thumbs = $derived.by((): ThumbsInput | null => {
		const source = pictures;
		const p = pts;
		const g = grid;
		const xs = x;
		const ys = y;
		if (!picturesOn || source.role === null || !p || !g || !xs || !ys) return null;
		const dataset = view.id;
		return {
			grid: g,
			xs,
			ys,
			want: (i) => {
				const item = pointItem(source, p, i, view);
				return item === null ? null : { key: itemKey(item), item };
			},
			sign: (item) => mediaLinks.resolve(dataset, item),
		};
	});

	// The active hit's point (the one in the player or the table), ringed and named: resolved via the shared key→index map;
	// or the point pressed, from the press on.
	const activeMark = $derived.by(() => {
		// The positions are read before the key is looked up: the index is added to in place as points arrive, so it is
		// they that say it may hold the row now.
		if (opening !== null) {
			const pressed = markAt(opening.point);
			return pressed && { ...pressed, name: '' };
		}
		if (!active || !x || !y) return null;
		const i = crossFilter.keyToIndex.get(hitKey(active));
		const mark = i === undefined ? null : markAt(i);
		// A row a link opened may carry its keys alone, whose id is no name: the ring marks it, and the player says it.
		const name = itemName(view, active);
		const named = !name.startsWith(String(active[view.docKeyField]));
		return mark && { ...mark, name: named ? name : '' };
	});

	// Data-space coords of the row the map is asked to centre on, once that row's point has arrived (a point not yet
	// arrived has no key), resolved as the ring's is.
	const focusXY = $derived.by((): { seq: number; x: number; y: number } | null => {
		const want = centreOn;
		const xs = x;
		const ys = y;
		if (!want || !xs || !ys) return null;
		const i = crossFilter.keyToIndex.get(want.key);
		if (i === undefined) return null;
		const mx = xs[i];
		const my = ys[i];
		return mx !== undefined && my !== undefined ? { seq: want.seq, x: mx, y: my } : null;
	});

	// A whole space whose points have all arrived without the row's will never centre on it: the request is let go, so
	// no later arrival moves the camera. A sampled space reads more chunks only as the person moves the camera, which
	// lets the request go too (`onMoved`), so only its first view's chunks can serve it.
	$effect(() => {
		const want = centreOn;
		if (!want || sampledOf !== null || !pts || x === null) return;
		if (arrived < (pts.total ?? pts.count)) return;
		if (crossFilter.keyToIndex.get(want.key) === undefined) onCentred?.(want.seq);
	});

	// ── filter-aware legend counts ────────────────────────────────────────────
	// The legend math is PURE (./atlas-legend, unit-testable): these thin deriveds
	// resolve the reactive store reads (filtered/selected sets, colorBy, theme),
	// the channel + ranking, and hand them to the builders. The presentational
	// <AtlasLegend/> renders the rows — it computes nothing.
	const visible = $derived(
		visibleIds(crossFilter.filteredIds, crossFilter.hasSelection ? crossFilter.selectedIds : null),
	);
	const legendFiltered = $derived(visible !== null);
	const clusterRows = $derived(
		pts?.cluster && clusterRanking
			? buildClusterLegend(pts.cluster, clusterRanking, visible, isDark)
			: [],
	);
	const clusterStatsValue = $derived(buildClusterStats(pts?.cluster, visible));
	const categoryChannel = $derived(channelFor(pts, crossFilter.colorBy));
	const categoryRows = $derived(
		buildCategoryLegend(categoryChannel, visible, isDark, MAX_DISTINCT),
	);
	const categoryTotal = $derived(categoryChannel?.labels.length ?? 0);
	const categoryTitleValue = $derived(deriveCategoryTitle(crossFilter.colorBy));

	// Colour modes: `cluster` (always), then each declared atlas channel present
	// in the points payload (by name, in descriptor order), then `none`. A channel
	// only appears once its column is built into /points, so the menu tracks data.
	const colorOptions = $derived.by((): (SelectOption & { value: ColorBy })[] => {
		const opts: (SelectOption & { value: ColorBy })[] = [{ value: 'cluster', label: 'Cluster' }];
		const p = pts;
		if (p) {
			for (const name of view.atlasChannels(crossFilter.space)) {
				if (p.channels[name]) opts.push({ value: name, label: channelLabel(name) });
			}
		}
		opts.push({ value: 'none', label: 'None' });
		return opts;
	});

	// Space tabs come from the descriptor's declared atlas spaces (DRY the
	// segmented toggle). The first declared space stays selectable; the rest are
	// gated until /status reports their projection built.
	const spaceTabs: { value: AtlasSpace; label: string; disabled: boolean; title: string }[] =
		$derived(
			view.atlasSpaces.map((s, i) => {
				const built = builtSpaces[s.name] ?? false;
				const disabled = i > 0 && !built;
				const label = channelLabel(s.name);
				return {
					value: s.name,
					label,
					disabled,
					title: disabled
						? `${label}: no projection has been written for this space yet`
						: `${label} embedding map`,
				};
			}),
		);

	// Pure geometry/grid helpers live in ./atlas-geometry + ./atlas-grid; these
	// thin wrappers bind them to the component's currently-loaded points/grid.
	/** The points drawn under `poly`: a sample point a chunk held stands for no point, since the chunk draws it. */
	function indicesInLasso(poly: Pt[]): number[] {
		if (!x || !y) return [];
		const loaded = pts?.loaded;
		const found = indicesInPolygon(x, y, poly);
		return loaded ? found.filter((i) => loaded[i] === 1) : found;
	}
	/** The dot nearest data `(qx, qy)`; none where the position lies under a cell's picture (its dots are not drawn,
	 *  and the picture itself, where it reaches, is found before this), and never a dot left out under one. */
	function pickIndex(qx: number, qy: number, covered: Covered): number | null {
		const xs = x;
		const ys = y;
		if (!grid || !xs || !ys || covered(qx, qy)) return null;
		const loaded = pts?.loaded;
		return nearestIndex(
			grid,
			xs,
			ys,
			qx,
			qy,
			(i) => (loaded !== undefined && loaded[i] !== 1) || covered(xs[i]!, ys[i]!),
		);
	}

	// ── load the table for a set of indices (capped; the full set stays in store) ─
	// Resolved by stable `_rowid` (one per point from /points) — the backend takes
	// exactly these rows, so even a max-size selection lists in a few hundred ms.
	async function loadTableForIndices(idx: number[]): Promise<void> {
		const seq = ++rowsSeq;
		rowsReading = false;
		rowsError = null;
		if (idx.length === 0) {
			onSelectionHits?.(Rows.empty(), 0);
			return;
		}
		const rowids = pts?.rowid;
		if (!rowids) {
			// No per-point rowid (e.g. a stale cached /points) — we can't fetch the
			// rows. Report an EMPTY selection (total 0, not idx.length) so the page
			// falls back to its search hits / empty-state rather than showing an empty
			// table under a misleading "N chunks" header. A cache-busted /points
			// (api.ts) restores rowids; this is just the belt-and-braces guard.
			console.warn('atlas: /points payload has no rowid — cannot list selection (stale cache?)');
			crossFilter.clearSelection(); // also undims the map so state stays consistent
			onSelectionHits?.(Rows.empty(), 0);
			return;
		}
		const ids = idx
			.slice(0, MAP_ROWS_MAX)
			.map((i) => rowids[i])
			.filter((r): r is number => r !== undefined);
		rowsReading = true;
		let hits = Rows.empty();
		let failed: unknown = null;
		try {
			hits = await atlasRows(ids);
		} catch (e) {
			failed = e;
		}
		if (seq !== rowsSeq) return;
		rowsReading = false;
		rowsError = failed;
		onSelectionHits?.(hits, failed === null ? idx.length : 0);
	}

	// ── GpuScatter callbacks ──────────────────────────────────────────────────
	const pointOf = ({ x, y, over, covered }: Pointed): number | null =>
		over?.index ?? pickIndex(x, y, covered);
	// hover → nearest index → tooltip (anchored at cursor)
	function onScatterHover(on: Pointed): void {
		hoverIndex = pointOf(on);
		hoverStandsFor = on.over?.count ?? 1;
		if (hoverIndex !== null) hoverAt = on.at;
	}
	function onScatterHoverEnd(): void {
		hoverIndex = null;
	}

	function onScatterPick(on: Pointed): void {
		const point = pointOf(on);
		if (point !== null) void openPoint(point);
	}
	/** Read the item of `point` and open it, unless another is opened first. */
	async function openPoint(point: number): Promise<void> {
		const rowid = pts?.rowid?.[point];
		if (rowid === undefined) return;
		const asked = { point, error: null };
		opening = asked;
		try {
			const rows = await atlasRows([rowid]);
			if (opening !== asked) return;
			opening = null;
			if (rows.length > 0) onopen(rows.row(0));
		} catch (error) {
			if (opening === asked) opening = { point, error };
		}
	}
	/** What the map could not read of what was last asked of it, and how to ask again. */
	const refused = $derived.by((): { what: string; error: unknown; again: () => void } | null => {
		if (opening !== null && opening.error !== null) {
			const { point, error } = opening;
			return { what: 'The item could not be opened.', error, again: () => void openPoint(point) };
		}
		if (rowsError === null) return null;
		return {
			what: 'The rows of the selection could not be read.',
			error: rowsError,
			again: () => void loadTableForIndices([...crossFilter.selectedIds]),
		};
	});

	// lasso → FULL index selection (drives dimming) + capped table fetch
	async function onScatterLasso(
		around: Pt[],
		pictured: { cells: Pt[]; side: number },
	): Promise<void> {
		// The points inside the lasso, and every point a picture inside it stands for.
		const inside = indicesInLasso(around);
		const idx =
			pictured.cells.length > 0 && x && y
				? [...new Set([...inside, ...indicesInCells(x, y, pictured.cells, pictured.side)])].sort(
						(a, b) => a - b,
					)
				: inside;
		crossFilter.setSelectedIndices(idx); // untruncated — drives the dim recolour
		await loadTableForIndices(idx);
	}

	// legend click → select an entire cluster / language (a first-class lasso)
	async function pickCluster(id: number): Promise<void> {
		const cl = pts?.cluster;
		if (!cl) return;
		crossFilter.selectCluster(id, cl);
		await loadTableForIndices([...crossFilter.selectedIds]);
	}

	/** Select every point in a category (language / topic / doc_topic) → table +
	 *  seedable search. The atlas analog of the Tree page's "show results". */
	async function pickCategory(code: number): Promise<void> {
		const ch = channelFor(pts, crossFilter.colorBy);
		if (!ch) return;
		const idx: number[] = [];
		for (let i = 0; i < ch.codes.length; i++) if (ch.codes[i] === code) idx.push(i);
		crossFilter.setSelectedIndices(idx);
		await loadTableForIndices(idx);
	}

	export function clearSelection(): void {
		crossFilter.clearSelection();
		void loadTableForIndices([]);
	}

	export function seedSearch(): void {
		const rowids = pts?.rowid;
		if (!rowids) return;
		const ids = [...crossFilter.selectedIds]
			.map((i) => rowids[i])
			.filter((r): r is number => r !== undefined);
		if (ids.length) onSeedSearch?.(ids);
	}

	const legendMode = $derived(crossFilter.colorBy);

	// What the panel's toolbar and footer say of the map, handed up as a value whenever it changes: the panel draws its
	// own tools from it (`AtlasTools.svelte`), so nothing the map owns is drawn after it is gone.
	const drawing = $derived(hasAtlas && error === null && pts !== null && !unbuilt && !gpuReason);
	const mapState = $derived.by((): AtlasMapState => {
		const total = pts?.total ?? pts?.count ?? 0;
		return {
			drawing,
			spaceTabs,
			colorOptions,
			pictures,
			picturesOn,
			density:
				total < DENSITY_FROM
					? `The density is drawn from ${DENSITY_FROM} points; this map has ${total.toLocaleString()}.`
					: null,
			selectionCount,
			selectionRows: rowsReading ? 'reading' : rowsError === null ? 'read' : 'failed',
			legendBeside,
			footer: drawing
				? {
						shown: `${arrived < total ? `${arrived.toLocaleString()} of ` : ''}${counted(total, 'point')}${
							selectionCount > 0
								? ` · ${selectionCount.toLocaleString()} selected${sampledOf !== null ? ' of the points drawn' : ''}`
								: ''
						}${
							visible !== null && visible.size !== selectionCount
								? ` · ${counted(visible.size, 'result')} lit`
								: ''
						}${
							nearMarks !== null
								? ` · ${nearMarks.marks.length} of ${counted(crossFilter.near?.keys.length ?? 0, 'similar item')} lit`
								: ''
						}`,
						cut: bothCuts(
							sampledOf !== null
								? {
										text: `Drawn from a sample of ${counted(sampledOf, 'point')}`,
										detail: `A sample of the ${counted(sampledOf, 'point')} is drawn; zoom in and the points in view fill in. A selection counts the points drawn.`,
									}
								: null,
							selectionListed(MAP_ROWS_MAX, selectionCount, SEND_TASK_CAP),
						),
						ms: readMs,
						settling: arrived < total,
					}
				: null,
		};
	});
	$effect(() => onstate?.(mapState));
	$effect(() => () => onstate?.(null));
</script>

{#if !hasAtlas}
	<div class="text-muted-foreground grid h-full place-items-center p-6 text-center text-sm">
		This dataset has no embedding map.
	</div>
{:else if error !== null}
	<div class="grid h-full place-items-center">
		<ReadFailure
			what="The embedding map could not be loaded."
			{error}
			onretry={() => void load(space, true)}
		/>
	</div>
{:else}
	<div
		{@attach observeSize((w, h) => ([mapW, mapH] = [w, h]))}
		data-map
		class="@container relative h-full min-h-0"
	>
		{#if status?.error && !status.current}
			<div class="grid h-full place-items-center">
				<ReadFailure
					what="The embedding map could not be loaded."
					error={status.error}
					onretry={() => void status.refresh()}
				/>
			</div>
		{:else if unbuilt}
			<div class="grid h-full place-items-center p-6 text-center">
				<div class="max-w-sm">
					<p class="text-foreground text-sm font-medium">No embedding map yet</p>
					<p class="text-muted-foreground mt-1 text-xs">
						The {channelLabel(crossFilter.space)} projection holds no points yet.
					</p>
				</div>
			</div>
		{:else if gpuReason}
			<!-- The reason belongs HERE, not only in <GpuScatter>: now that an unsupported browser never
			     fetches, `pts` stays null and the scatter never mounts, so its own message would never be
			     reached and the panel would spin for ever. Same wording, one source (`gpu-support.ts`). -->
			<div
				class="text-muted-foreground flex h-full flex-col items-center justify-center gap-1 px-6 text-center text-sm"
			>
				<span class="text-destructive">{gpuReason}</span>
				<span
					>The embedding map draws with WebGPU. Search, the tree and the graph's table work without
					it.</span
				>
			</div>
		{:else if loading || !x || !y || !xBits || !yBits || !pts || !baseRgb || !pointState}
			<div class="grid h-full place-items-center">
				<Spinner showLabel label="Loading embedding map…" />
			</div>
		{:else}
			{#if mapW > 0 && mapH > 0}
				<GpuScatter
					{xBits}
					{yBits}
					{fitBounds}
					{fitGrows}
					{baseRgb}
					state={pointState}
					{filterAlpha}
					noiseAlpha={NOISE_ALPHA}
					{pointSize}
					width={mapW}
					height={mapH}
					onHover={onScatterHover}
					onHoverEnd={onScatterHoverEnd}
					onPick={onScatterPick}
					onLasso={onScatterLasso}
					{mode}
					marker={activeMark}
					hovered={hoveredMark}
					near={nearMarks}
					names={mapNames}
					density={crossFilter.density}
					focus={focusXY}
					onFocused={onCentred}
					onMoved={() => {
						if (centreOn) onCentred?.(centreOn.seq);
					}}
					insets={fitInsets}
					{thumbs}
					thumbPlacement={crossFilter.picturePlacement}
					onView={(box) => (viewBox = box)}
					{arrivals}
					{spans}
				/>
			{/if}

			<AtlasTooltip
				{pts}
				index={hoverIndex}
				standsFor={hoverStandsFor}
				x={hoverAt.x}
				y={hoverAt.y}
				within={{ width: mapW, height: mapH }}
				source={pictures}
				names={clusterCalled}
				rgb={hoveredMark?.rgb ?? null}
			/>

			{#if refused}
				<div
					class="pointer-events-none absolute top-2 right-2 left-2 z-10 flex"
					class:right-64={legendBeside}
				>
					<div class={NOTE} data-over-canvas>
						<span class="text-destructive min-w-0" role="alert"
							>{refused.what} {failureText(refused.error)}</span
						>
						{#if !isVersionGone(refused.error) && !refusesRequest(statusOf(refused.error) ?? 0)}
							<Button variant="ghost" size="xs" onclick={refused.again}>Try again</Button>
						{/if}
					</div>
				</div>
			{/if}

			<!-- legend / distribution (clickable → select); behind the toolbar's Legend on a narrow map -->
			<div class={legendOpen || legendBeside ? 'contents' : 'hidden'}>
				<AtlasLegend
					{legendMode}
					{clusterRows}
					clusterNames={clusterCalled}
					{categoryRows}
					clusterStats={clusterStatsValue}
					categoryTitle={categoryTitleValue}
					{categoryTotal}
					{legendFiltered}
					hidden={hiddenCodes}
					{isDark}
					onPickCluster={pickCluster}
					onPickCategory={pickCategory}
					onToggleHidden={(code) => crossFilter.toggleHidden(hiddenLabelOf(code, modeLabels))}
					onShowAll={() => crossFilter.showAll()}
				/>
			</div>
		{/if}
	</div>
{/if}
