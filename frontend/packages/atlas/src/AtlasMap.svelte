<script module lang="ts">
	import type { Snippet } from 'svelte';
	import type { ColorBy } from './atlas-state.svelte.ts';
	import type { GroupName } from './atlas-names.ts';
	import type { Points } from './points.ts';

	/** What a drag on the map does. */
	export type AtlasTool = 'lasso' | 'pan';

	/** A point of the map: its index, and what names it. */
	export interface MapPoint {
		index: number;
		/** Its key ({@link keyOf}), and the values it is of. */
		key: string;
		identity: Identity;
		/** Its stable row id, where the points carry one. */
		rowid: number | null;
	}

	/** What the map's card is drawn from: the point under the pointer, where the pointer is, and what the map calls and
	 *  colours it by. */
	export interface Hovered {
		points: Points;
		/** Null while the pointer is on no point. */
		index: number | null;
		/** How many points the picture under the pointer stands for (1 for a dot). */
		standsFor: number;
		/** The pointer's place, CSS px from the map's top left, and the map's size. */
		at: { x: number; y: number };
		within: { width: number; height: number };
		/** What each cluster is called. */
		names: ReadonlyMap<number, GroupName>;
		/** The point's own colour, as bytes. */
		rgb: readonly [number, number, number] | null;
		channelName: (name: string) => string;
	}

	/** Why the map draws nothing: this browser cannot, or its points could not be read (`again` reads them again). */
	export type Undrawn =
		| { kind: 'unsupported'; reason: string }
		| { kind: 'failed'; error: unknown; again: () => void };

	/** What an app's own toolbar and footer may say of the map, as plain values. */
	export interface MapFacts {
		/** The map has points to show. */
		drawing: boolean;
		/** How many points have arrived, and how many there are in all. */
		arrived: number;
		total: number;
		/** How many points the sample drawn was taken from; null where every point is drawn. */
		sampledOf: number | null;
		/** How many points a filter and a selection leave lit; null while neither is on. */
		lit: number | null;
		/** How many of the neighbours asked for are shown; null while none are asked for. */
		near: { shown: number; asked: number } | null;
		/** How long the read behind what is shown took; null for points in memory. */
		ms: number | null;
		/** What the points can be coloured by, and what they are. */
		colours: readonly { value: ColorBy; label: string }[];
		colouredBy: ColorBy;
		/** Why the density under the points cannot be drawn; null where it can. */
		density: string | null;
		/** The map is wide enough to hold its legend beside its points; a narrower one shows it by `legendOpen`. */
		legendBeside: boolean;
	}
</script>

<script lang="ts">
	/**
	 * A map of points in two dimensions, drawn with WebGPU: panned, zoomed, lassoed, coloured by a category or a number,
	 * with a legend, the regions' names, the density under them and, where the app has them, each point's picture.
	 *
	 * It draws what its {@link PointSource} gives, points held in memory or a manifest whose chunks are read as the view
	 * needs them, and fetches nothing else. What the reader did to it is its {@link AtlasState}, which the app makes and
	 * passes; what the reader picks or presses is told through `onselection` and `onpress`.
	 *
	 * What is lit is a byte a point beside its colour (the shader reads each point's own opacity), so a filter or a
	 * selection writes the states alone.
	 */
	import { observeSize } from '@ui-kit/core/element-size';
	import GpuScatter, { type Pointed } from './gpu-scatter.svelte';
	import type { NearMarks } from './atlas-spokes.pipeline.ts';
	import { program as dotProgram } from './atlas-points.pipeline.ts';
	import { compileAhead } from '@workbench/gpu/pipelines';
	import { ChunkReader, overlaps, type Box, type ChunkRef } from '@workbench/arrow/chunks';
	import { extentOf, keyOf, type AtlasAssembly, type Identity } from './points.ts';
	import type { PointSource } from './source.ts';
	import { untrack } from 'svelte';
	import { themeRgba } from '@workbench/gpu/theme-colours';
	import { clusterNames, groupPlaces, type MapName } from './atlas-names.ts';
	import { DENSITY_FROM } from './atlas-look.ts';
	import {
		AtlasState,
		buildKeyIndex,
		KeyIndex,
		hiddenCodesOf,
		hiddenLabelOf,
	} from './atlas-state.svelte.ts';
	import { gpuUnsupportedReason } from '@workbench/gpu/gpu-support';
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
	import { indicesInCells, type ThumbPlacement } from './atlas-thumbs.ts';
	import type { Picture, ThumbsInput } from './atlas-thumb-loader.ts';
	import PointCard from './PointCard.svelte';
	import AtlasLegend from './AtlasLegend.svelte';
	import NumberLegend from './NumberLegend.svelte';
	import { numberColours, numberRange } from './atlas-numbers.ts';
	import {
		visibleIds,
		buildClusterLegend,
		clusterStats as buildClusterStats,
		buildCategoryLegend,
		channelLabel,
		type CategoryChannel,
		type ClusterRanking,
	} from './atlas-legend.ts';
	import { Button } from '@ui-kit/core/button';
	import { Spinner } from '@ui-kit/core/spinner';
	import { appearance } from '@ui-kit/core/appearance';

	/** Whether a data position lies in a cell whose dots are left out under its picture. */
	type Covered = (x: number, y: number) => boolean;

	/** How wide the map must be to hold its legend beside its points, CSS px. */
	const LEGEND_BESIDE_PX = 672;

	let {
		source,
		atlas,
		active = null,
		centreOn = null,
		oncentred,
		onselection,
		onhover,
		onpress,
		pictures = null,
		placement = 'grid',
		density = true,
		channelName = channelLabel,
		clearOfLegend = false,
		mode = $bindable('lasso'),
		pointSize = $bindable(0),
		filterAlpha = $bindable(DIM_ALPHA),
		legendOpen = $bindable(false),
		card,
		instead,
		over,
		onfacts,
	}: {
		/** The points to draw; null while the app does not know them yet, which keeps what is shown. */
		source: PointSource | null;
		/** What the reader has done to this map: one a map, the app's to make and to keep. */
		atlas: AtlasState;
		/** The point ringed, by its key, and the name written beside it. */
		active?: { key: string; name: string } | null;
		/** A point the map centres its camera on once it is in, numbered so each request moves the camera once. */
		centreOn?: { key: string; seq: number } | null;
		/** Told the request is done: the camera was moved for it, or it will not be (the person moved the camera
		 *  first, or every point arrived without it). */
		oncentred?: (seq: number) => void;
		/** Told the selection is another (`atlas.selectedIds`), or is of points just shown. */
		onselection?: () => void;
		/** Told the point under the pointer each time it is another; null for none. */
		onhover?: (point: MapPoint | null) => void;
		/** Told the point pressed. */
		onpress?: (point: MapPoint) => void;
		/** A point's picture, drawn in its place where there is room; null draws dots alone. */
		pictures?: ((identity: Identity) => Picture | null) | null;
		/** Where the pictures are drawn: in a tidy grid, or at their points. */
		placement?: ThumbPlacement;
		/** Whether the density is drawn under the points, where there are enough of them. */
		density?: boolean;
		/** What a channel or a number is called on screen. */
		channelName?: (name: string) => string;
		/** Whether the points are fitted beside the legend where it stands at the map's side, rather than under it. */
		clearOfLegend?: boolean;
		/** What a drag does. */
		mode?: AtlasTool;
		/** The points' size, 0 for the map's own. */
		pointSize?: number;
		/** How visible the points a filter or a selection leaves out are, 0 to 160. */
		filterAlpha?: number;
		/** Whether the legend shows on a narrow map, where it is a toggle (always shown when wide). */
		legendOpen?: boolean;
		/** The card beside the pointer, in place of the map's own; drawn all the while the map is, so it may keep what
		 *  it read. */
		card?: Snippet<[Hovered]>;
		/** What stands in the map's place while it draws nothing. */
		instead?: Snippet<[Undrawn]>;
		/** What lies over the map, before its legend. */
		over?: Snippet;
		/** Told what a toolbar or a footer may say of the map each time it changes; null once the map is gone. */
		onfacts?: (facts: MapFacts | null) => void;
	} = $props();

	/** How many distinct hues the categories take, the largest first; the rest share one grey. */
	const MAX_DISTINCT = 512;

	/** What the map's last read threw; null while none failed. */
	let error = $state.raw<unknown>(null);
	let loading = $state(true);
	let pts = $state.raw<Points | null>(null);
	let x = $state.raw<Float32Array | null>(null);
	let y = $state.raw<Float32Array | null>(null);
	let fitBounds = $state.raw<{ minX: number; minY: number; maxX: number; maxY: number }>({
		minX: 0,
		minY: 0,
		maxX: 1,
		maxY: 1,
	});
	let grid = $state.raw<SpatialGrid | null>(null); // uniform bucket index for hover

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
	/** The chunks of the space shown, read as the view needs them. */
	let reader: ChunkReader | null = null;
	/** The box of data the canvas shows, as the scatter last told it; null before it has drawn. */
	let viewBox = $state.raw<Box | null>(null);
	/** The universe (the name of a source) the camera was last fitted to. */
	let fittedUniverse: string | null = null;
	/** Which load is current: a load superseded while it waited lets go of everything it started. */
	let loadSeq = 0;
	/** The ranges of points that arrived since they were last shown, shown together in the next task. A task, not an
	 *  animation frame: a frame waits on the one before it, and the map's first frame (its pipelines built) took 1 to 2.6 s
	 *  on SwiftShader under load (measured 2026-12-06), so points in hand waited on it. */
	let arrivedRanges: [number, number][] = [];
	let arrivalTask: ReturnType<typeof setTimeout> | null = null;
	/** The least time between two showings of a whole space's arrived points, and when they were last shown. Each showing
	 *  recolours and re-flags every point held (a million in a space read whole, about 150 ms on a workstation), so chunks arriving one at a time are shown a few at once.
	 *  A sampled space holds few points and is shown one chunk a task, however many landed together (from the browser's
	 *  cache they land at once: eleven chunks of 10M points keyed and written in one task of 88 ms), so no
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

	/** The points shown, here and to whoever holds the map's state. */
	function place(p: Points): void {
		pts = p;
		x = p.x;
		y = p.y;
		atlas.points = p;
	}

	/** Show `p` as it stands (its arrays sized to every point), indexed afresh for the hover and the selection: the same
	 *  universe keeps its selection, its filter and what is hidden. `layout` is what its indices are of. */
	function show(p: Points, layout: object, universe: string, bounds: Box): void {
		place(p);
		arrivals = null;
		spans = spansOf(p.loaded);
		grid = buildGrid(p.x, p.y, bounds);
		// Only the points held are keyed: a point not yet arrived has no identity.
		const keys = new KeyIndex();
		for (const [from, to] of spans ?? [[0, p.count]]) keys.add(p, from, to);
		atlas.resetForSpace(keys, universe, layout);
	}

	/** Show the points of `ranges`, which just arrived: only they are bucketed for the hover, keyed for the
	 *  cross-filter and written to the GPU; what the rest of the map derives from the points is read again once. */
	function showArrived(
		assembly: AtlasAssembly,
		universe: string,
		ranges: [number, number][],
	): void {
		const p = assembly.points();
		const keys = atlas.keyToIndex;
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
		place(p);
		atlas.resetForSpace(keys, universe, assembly);
	}

	/** Whether a chunk lies in the view (every chunk, before the canvas has told its view). */
	function inView(ref: ChunkRef): boolean {
		const box = viewBox;
		return box === null || ref.box === null || overlaps(ref.box, box);
	}

	/** The assembly the map shows, while it shows one, and its universe. */
	let shown: AtlasAssembly | null = null;
	/** The assembly this map took, and the read of a manifest under way: each given back when another load begins. */
	let taken: AtlasAssembly | null = null;
	let opening: AbortController | null = null;
	function letGo(): void {
		taken?.leave();
		taken = null;
		opening?.abort();
		opening = null;
	}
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
				atlas.forgetRange(range[0], range[1], restored);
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
		place(p);
		spans = spansOf(p.loaded);
		grid = buildGrid(p.x, p.y, assembly.box);
		atlas.resetForSpace(atlas.keyToIndex, universe, assembly);
	}

	const sameBox = (a: Box, b: Box): boolean =>
		a.minX === b.minX && a.minY === b.minY && a.maxX === b.maxX && a.maxY === b.maxY;

	/** Whether a failure says a chunk is no longer listed: an error whose `status` is 404. */
	const isGone = (e: unknown): boolean =>
		typeof e === 'object' && e !== null && (e as { status?: unknown }).status === 404;

	/** Draw the points of `from`: those it holds at once, else its manifest and then the chunks in view; `again` asks for
	 *  the manifest afresh (a retry, or a chunk that is no longer listed), never for the answer it had. */
	async function load(from: PointSource, again = false, refound = false): Promise<void> {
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
		letGo();
		if (arrivalTask !== null) clearTimeout(arrivalTask);
		arrivalTask = null;
		if (detailTask !== null) clearTimeout(detailTask);
		detailTask = null;
		arrivedRanges = [];
		if ('points' in from) {
			const { points, name } = from;
			const box = extentOf(points);
			if (name !== fittedUniverse || !sameBox(box, fitBounds)) fitBounds = box;
			fittedUniverse = name;
			fitGrows = false;
			askedAt = null;
			readMs = null;
			sampledOf = null;
			show(points, points, name, box);
			loading = false;
			onselection?.();
			return;
		}
		try {
			const asked = new AbortController();
			opening = asked;
			const opened = await from.open(asked.signal, again);
			// Its decoding (the manifest, the sample) and the first showing are tasks apart, so no one frame holds both:
			// measured on 10M points, one task of 112 ms, 50 of them decoding and 35 showing.
			await new Promise((resolve) => setTimeout(resolve, 0));
			// A later load started while this one waited: it owns the map.
			if (seq !== loadSeq) return;
			const assembly = opened.take();
			taken = assembly;
			const universe = from.name;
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
			show(assembly.points(), assembly, universe, box);
			if (askedAt !== null) readMs = performance.now() - askedAt;
			sampledOf = assembly.sampled ? assembly.manifest.count : null;
			// A selection the same points kept is told again; a new universe starts with none.
			onselection?.();
			const next = new ChunkReader(
				'atlas-chunk',
				universe,
				assembly.manifest.chunks,
				// The read is timed from the first fetch it starts, not from when the view moved: a pan that wants no new
				// chunk starts no read, and one that does is timed from its first fetch to its last arrival shown.
				async (ref, signal) => {
					askedAt ??= performance.now();
					fetching += 1;
					try {
						return await from.chunk(ref, signal);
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
					if (isGone(e) && !refound) void load(from, true, true);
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
		letGo();
		if (arrivalTask !== null) clearTimeout(arrivalTask);
		if (detailTask !== null) clearTimeout(detailTask);
	});

	// Can this browser draw the map at all? Probed once per page, and before any point is read.
	// `undefined` = not probed yet, `null` = supported, a string = the reason it is not. The three states
	// are distinct on purpose: treating "not yet known" as "supported" would fetch on the first tick and
	// defeat the gate, and treating it as "unsupported" would flash an error on every load.
	let gpuReason = $state<string | null | undefined>(undefined);
	void gpuUnsupportedReason().then((reason) => (gpuReason = reason));

	// Drawn whenever the source is another, once it is known that this browser can draw it: points it cannot draw are
	// never read.
	$effect(() => {
		const from = source;
		if (from === null || gpuReason !== null) return;
		// Only another source is a reason to load again, never what a load reads on its way (the selection it carries over,
		// an app's own state in `open`).
		untrack(() => void load(from));
	});

	/** What the points can be coloured by: their cluster where they are grouped, then each channel and each number they
	 *  carry, then nothing. */
	const colours = $derived.by((): { value: ColorBy; label: string }[] => {
		const named = [...Object.keys(pts?.channels ?? {}), ...Object.keys(pts?.numbers ?? {})];
		return [
			...((pts?.clustered ?? pts?.cluster !== undefined)
				? [{ value: 'cluster', label: 'Cluster' }]
				: []),
			...named.map((name) => ({ value: name, label: channelName(name) })),
			{ value: 'none', label: 'None' },
		];
	});
	/** What they are coloured by: the reader's choice where these points offer it, else the first they offer. */
	const colouredBy = $derived<ColorBy>(
		(colours.find((o) => o.value === atlas.colorBy) ?? colours[0]!).value,
	);

	/** The points' distance from the canvas's edges: an overlay's edge (12 px, `top-3`) and 8 px clear of it, so no point
	 *  is fitted against a border; and what the legend covers at the map's side, with that margin. */
	const MARGIN = 20;
	const LEGEND_PX = 240;
	const legendDrawn = $derived.by(
		() => colouredBy !== 'none' && (pts?.numbers?.[colouredBy] === undefined || range !== null),
	);
	const right = $derived(clearOfLegend && legendBeside && legendDrawn ? LEGEND_PX : MARGIN);
	const fitInsets = $derived({ top: MARGIN, right, bottom: MARGIN, left: MARGIN });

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

	/** The factorized (codes, labels) pair backing a categorical colour mode, read by name from `points.channels`.
	 *  `cluster`/`none` are NOT channels (cluster carries its own noise/#id/hide semantics). */
	function channelFor(p: Points | null, mode: ColorBy): CategoryChannel | null {
		if (!p || mode === 'cluster' || mode === 'none') return null;
		return p.channels?.[mode] ?? null;
	}

	// Membership state enum bytes (must match the WGSL fragment + the old alphaFor
	// priority): 0=NORMAL (full), 1=NOISE (noiseAlpha), 2=DIMMED (filterAlpha),
	// 3=HIDDEN (discard). DIMMED outranks NOISE — a filtered-out/unselected noise
	// point dims to filterAlpha, exactly as the old alphaFor did.
	const ST_NORMAL = 0;
	const ST_NOISE = 1;
	const ST_DIMMED = 2;
	const ST_HIDDEN = 3;

	/** The least and the greatest of the numbers shown as colours; null where none are. */
	const range = $derived(numberRange(pts?.numbers?.[colouredBy]));

	/**
	 * Per-point base RGB hue (length 3*count) — the category colour ONLY, no
	 * alpha. The shader applies the state-derived alpha. Rebuilt only when the
	 * HUE changes: colouredBy / theme (isDark) / space (pts) / clusterRanking — NOT
	 * on the filterAlpha slider, NOT on selection. (hidden points are handled by
	 * the state buffer, so `hidden` is intentionally not a dep here.)
	 */
	const baseRgb = $derived.by((): Uint8Array | null => {
		const p = pts;
		if (!p) return null;
		const n = p.count;
		const colorBy = colouredBy;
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

		const values = p.numbers?.[colorBy];
		if (values) {
			const colour = numberColours(range);
			for (let i = 0; i < n; i++) write(i, colour(values[i]!) ?? NOISE_RGB);
			return buf;
		}

		// colorBy === 'none' (or the channel's data is absent): one accent hue.
		const accent = ACCENT_RGB;
		for (let i = 0; i < n; i++) write(i, accent);
		return buf;
	});

	/**
	 * Per-point membership state (length count, 1 byte/point). Rebuilt only on
	 * filteredIds / selectedIds / hidden / colouredBy / space change — NOT on the
	 * filterAlpha slider (a uniform) and NOT on theme. This is the buffer a
	 * selection/filter change re-uploads (8× smaller than the old RGBA).
	 */
	/** The labels of the colour mode shown: a channel's, or null for the clusters (a cluster's id is its label). */
	const modeLabels = $derived(
		colouredBy === 'cluster' ? null : (channelFor(pts, colouredBy)?.labels ?? []),
	);
	/** The codes of the categories hidden in the colour mode shown: a hidden category is kept by its label
	 *  (`atlas-state.svelte.ts`), and its code is this assembly's. */
	const hiddenCodes = $derived(hiddenCodesOf(atlas.hiddenIn(colouredBy), modeLabels));
	// The selection holds what is seen: what the reader hides leaves it, and a lasso passes it over.
	$effect(() => {
		atlas.colouredBy = colouredBy;
		void hiddenCodes;
		untrack(() => {
			if (atlas.dropHidden()) onselection?.();
		});
	});

	const memberState = $derived.by((): Uint8Array | null => {
		const p = pts;
		if (!p) return null;
		const n = p.count;
		const colorBy = colouredBy;
		const buf = new Uint8Array(n);

		// Read both cross-filter Sets once (tracks them as deps + avoids 145k method
		// calls). A point EXCLUDED by either the search filter or the lasso/cluster
		// selection becomes DIMMED (the shader applies the slider's filterAlpha).
		const fIds = atlas.filteredIds;
		const sel = atlas.selectedIds;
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

		// A number, or `none`: no noise/hidden semantics — only the dim membership.
		for (let i = 0; i < n; i++) {
			buf[i] =
				(fIds !== null && !fIds.has(i)) || (selActive && !sel.has(i)) ? ST_DIMMED : ST_NORMAL;
		}
		return buf;
	});

	/** The listed neighbours' points and their item's (`atlas.near`), nearest first, those that have arrived. */
	const nearPoints = $derived.by((): { of: number | null; at: number[] } | null => {
		const near = atlas.near;
		// The positions first, as `activeMark` reads them: they say the index may hold a point now.
		if (near === null || !x || !y) return null;
		const at = (key: string): number | null => atlas.keyToIndex.get(key) ?? null;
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
	/** What each cluster is called: its topic, where they carry a `topic` channel and the cluster's points agree
	 *  on one, else its number (`atlas-names.ts`). The legend and the hover card say the same. */
	const clusterCalled = $derived(
		pts?.cluster
			? clusterNames(pts.cluster, pts.channels?.['topic'] ?? null)
			: new Map<number, GroupName>(),
	);
	/** Each colour group's name at the middle of its points: a cluster's, or a channel's value. */
	const mapNames = $derived.by((): MapName[] => {
		const [p, xs, ys, rgb] = [pts, x, y, baseRgb];
		if (!p || !xs || !ys || !rgb) return [];
		const channel = channelFor(p, colouredBy);
		const codes = colouredBy === 'cluster' ? p.cluster : channel?.codes;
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

	// ── pictures ─────────────────────────────────────────────────────────
	/** The scatter's input while the app gives pictures: each point's is found from what names it. */
	const thumbs = $derived.by((): ThumbsInput | null => {
		const [pictureOf, p, g, xs, ys] = [pictures, pts, grid, x, y];
		if (!pictureOf || !p || !g || !xs || !ys) return null;
		return {
			grid: g,
			xs,
			ys,
			want: (i) => {
				const identity = p.identity(i);
				return identity === null ? null : pictureOf(identity);
			},
		};
	});

	// The active point, ringed and named.
	const activeMark = $derived.by(() => {
		// The positions are read before the key is looked up: the index is added to in place as points arrive, so it is
		// they that say it may hold the point now.
		if (!active || !x || !y) return null;
		const i = atlas.keyToIndex.get(active.key);
		const mark = i === undefined ? null : markAt(i);
		return mark && { ...mark, name: active.name };
	});

	// Data-space coords of the row the map is asked to centre on, once that row's point has arrived (a point not yet
	// arrived has no key), resolved as the ring's is.
	const focusXY = $derived.by((): { seq: number; x: number; y: number } | null => {
		const want = centreOn;
		const xs = x;
		const ys = y;
		if (!want || !xs || !ys) return null;
		const i = atlas.keyToIndex.get(want.key);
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
		if (atlas.keyToIndex.get(want.key) === undefined) oncentred?.(want.seq);
	});

	// ── filter-aware legend counts ────────────────────────────────────────────
	// The legend math is PURE (./atlas-legend, unit-testable): these thin deriveds
	// resolve the reactive store reads (filtered/selected sets, colorBy, theme),
	// the channel + ranking, and hand them to the builders. The presentational
	// <AtlasLegend/> renders the rows — it computes nothing.
	const visible = $derived(
		visibleIds(atlas.filteredIds, atlas.hasSelection ? atlas.selectedIds : null),
	);
	const legendFiltered = $derived(visible !== null);
	const clusterRows = $derived(
		pts?.cluster && clusterRanking
			? buildClusterLegend(pts.cluster, clusterRanking, visible, isDark)
			: [],
	);
	const clusterStatsValue = $derived(buildClusterStats(pts?.cluster, visible));
	const categoryChannel = $derived(channelFor(pts, colouredBy));
	const categoryRows = $derived(
		buildCategoryLegend(categoryChannel, visible, isDark, MAX_DISTINCT),
	);
	const categoryTotal = $derived(categoryChannel?.labels.length ?? 0);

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

	// ── GpuScatter callbacks ──────────────────────────────────────────────────
	const pointOf = ({ x, y, over, covered }: Pointed): number | null =>
		over?.index ?? pickIndex(x, y, covered);
	// hover → nearest index → tooltip (anchored at cursor)
	function onScatterHover(on: Pointed): void {
		hoverOn(pointOf(on));
		hoverStandsFor = on.over?.count ?? 1;
		if (hoverIndex !== null) hoverAt = on.at;
	}
	const onScatterHoverEnd = (): void => hoverOn(null);
	function hoverOn(index: number | null): void {
		if (index === hoverIndex) return;
		hoverIndex = index;
		onhover?.(index === null ? null : named(index));
	}

	/** The point `index` as the app is told of it; null for one that names nothing. */
	function named(index: number): MapPoint | null {
		const identity = pts?.identity(index);
		if (!identity) return null;
		return { index, key: keyOf(identity), identity, rowid: pts?.rowid?.[index] ?? null };
	}

	function onScatterPick(on: Pointed): void {
		const index = pointOf(on);
		const point = index === null ? null : named(index);
		if (point !== null) onpress?.(point);
	}

	/** Select what the lasso holds, every point of it. */
	function onScatterLasso(around: Pt[], pictured: { cells: Pt[]; side: number }): void {
		// The points inside the lasso, and every point a picture inside it stands for.
		const inside = indicesInLasso(around);
		const idx =
			pictured.cells.length > 0 && x && y
				? [...new Set([...inside, ...indicesInCells(x, y, pictured.cells, pictured.side)])].sort(
						(a, b) => a - b,
					)
				: inside;
		atlas.setSelectedIndices(idx);
		onselection?.();
	}

	/** Select a whole cluster, picked in the legend. */
	function pickCluster(id: number): void {
		const cl = pts?.cluster;
		if (!cl) return;
		showAgain(id);
		atlas.selectCluster(id, cl);
		onselection?.();
	}

	/** A category picked is one to see: hidden, it is shown again. */
	function showAgain(code: number): void {
		if (hiddenCodes.has(code)) atlas.toggleHidden(colouredBy, hiddenLabelOf(code, modeLabels));
	}

	/** Select a whole category, picked in the legend. */
	function pickCategory(code: number): void {
		const ch = channelFor(pts, colouredBy);
		if (!ch) return;
		showAgain(code);
		const idx: number[] = [];
		for (let i = 0; i < ch.codes.length; i++) if (ch.codes[i] === code) idx.push(i);
		atlas.setSelectedIndices(idx);
		onselection?.();
	}

	// What a toolbar and a footer may say of the map, told as values whenever they change, so nothing the map owns is drawn
	// after it is gone.
	const facts = $derived.by((): MapFacts => {
		const total = pts?.total ?? pts?.count ?? 0;
		return {
			drawing: error === null && pts !== null && !gpuReason,
			arrived,
			total,
			sampledOf,
			lit: visible === null ? null : visible.size,
			near:
				nearMarks === null
					? null
					: { shown: nearMarks.marks.length, asked: atlas.near?.keys.length ?? 0 },
			ms: readMs,
			colours,
			colouredBy,
			density:
				total < DENSITY_FROM
					? `The density is drawn from ${DENSITY_FROM} points; this map has ${total.toLocaleString()}.`
					: null,
			legendBeside,
		};
	});
	$effect(() => onfacts?.(facts));
	$effect(() => () => onfacts?.(null));
</script>

{#snippet undrawn(why: Undrawn)}
	{#if instead}
		{@render instead(why)}
	{:else}
		<div
			class="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-sm"
			role="alert"
		>
			{#if why.kind === 'unsupported'}
				<p class="text-destructive">{why.reason}</p>
				<p class="text-muted-foreground">The map draws with WebGPU.</p>
			{:else}
				<p class="text-destructive">
					The map could not be loaded. {why.error instanceof Error
						? why.error.message
						: String(why.error)}
				</p>
				<Button variant="secondary" size="sm" onclick={why.again}>Try again</Button>
			{/if}
		</div>
	{/if}
{/snippet}

{#if error !== null && source !== null}
	{@const from = source}
	{@render undrawn({ kind: 'failed', error, again: () => void load(from, true) })}
{:else}
	<div
		{@attach observeSize((w, h) => ([mapW, mapH] = [w, h]))}
		data-map
		class="@container relative h-full min-h-0"
	>
		{#if gpuReason}
			{@render undrawn({ kind: 'unsupported', reason: gpuReason })}
		{:else if loading || !x || !y || !pts || !baseRgb || !pointState}
			<div class="grid h-full place-items-center">
				<Spinner showLabel label="Loading the map…" />
			</div>
		{:else}
			{#if mapW > 0 && mapH > 0}
				<GpuScatter
					{x}
					{y}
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
					{density}
					focus={focusXY}
					onFocused={oncentred}
					onMoved={() => {
						if (centreOn) oncentred?.(centreOn.seq);
					}}
					insets={fitInsets}
					{thumbs}
					thumbPlacement={placement}
					onView={(box) => (viewBox = box)}
					{arrivals}
					{spans}
				/>
			{/if}

			{@const hovered = {
				points: pts,
				index: hoverIndex,
				standsFor: hoverStandsFor,
				at: hoverAt,
				within: { width: mapW, height: mapH },
				names: clusterCalled,
				rgb: hoveredMark?.rgb ?? null,
				channelName,
			}}
			{#if card}{@render card(hovered)}{:else}<PointCard {hovered} />{/if}

			{@render over?.()}

			<!-- legend / distribution (clickable → select); on a narrow map only when asked for -->
			<div class={legendOpen || legendBeside ? 'contents' : 'hidden'}>
				{#if range}
					<NumberLegend title={channelName(colouredBy)} {range} />
				{/if}
				<AtlasLegend
					legendMode={colouredBy}
					{clusterRows}
					clusterNames={clusterCalled}
					{categoryRows}
					clusterStats={clusterStatsValue}
					categoryTitle={channelName(colouredBy)}
					{categoryTotal}
					{legendFiltered}
					hidden={hiddenCodes}
					{isDark}
					onPickCluster={pickCluster}
					onPickCategory={pickCategory}
					onToggleHidden={(code) => atlas.toggleHidden(colouredBy, hiddenLabelOf(code, modeLabels))}
					onShowAll={() => atlas.showAll(colouredBy)}
				/>
			</div>
		{/if}
	</div>
{/if}
