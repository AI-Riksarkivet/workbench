<script module lang="ts">
	import type { Snippet } from 'svelte';
	import type { ColorBy } from './atlas-state.svelte.ts';
	import type { GroupName } from './atlas-names.ts';
	import type { Points } from './points.ts';

	/** What a drag on the map does. */
	export type AtlasTool = 'pan' | 'lasso';

	/** A point of the map: what names it. */
	export interface MapPoint {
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
		/** What the points are coloured by. */
		colouredBy: ColorBy;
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
		/** How many of the points that have arrived the filter finds; null while none is on. */
		lit: number | null;
		/** How many of the neighbours asked for are shown; null while none are asked for. */
		near: { shown: number; asked: number } | null;
		/** How many points lie outside what the camera opened on, far from the rest; `about` where they were told from a sample. */
		outside: { points: number; about: boolean };
		/** How long the read behind what is shown took; null for points in memory. */
		ms: number | null;
		/** What the points can be coloured by, and what they are. */
		colours: readonly { value: ColorBy; label: string }[];
		colouredBy: ColorBy;
		/** The map is wide enough to hold its legend beside its points; a narrower one shows it by `legendOpen`. */
		legendShown: boolean;
	}
</script>

<script lang="ts">
	/**
	 * A map of points in two dimensions, drawn with WebGPU: panned, zoomed, lassoed, coloured by a category or a number,
	 * with a legend, the regions' names and, where the app has them, each point's picture.
	 *
	 * It draws what its {@link PointSource} gives, points held in memory or a manifest whose chunks are read as the view
	 * needs them, and fetches nothing else. What the reader did to it is its {@link AtlasState}, which the app makes and
	 * passes; what the reader picks or presses is told through `onselection` and `onpress`.
	 *
	 * What is lit is a byte a point beside its colour (the shader reads each point's own opacity), so a filter or a
	 * selection writes the states alone.
	 */
	import { on } from 'svelte/events';
	import { observeSize } from '@ui-kit/core/element-size';
	import { controlTakes } from '@workbench/keys/owner';
	import { pressed } from '@workbench/keys';
	import { ATLAS_KEYS } from './atlas-keys.ts';
	import GpuScatter, { type Pointed } from './gpu-scatter.svelte';
	import type { NearMarks } from './atlas-spokes.pipeline.ts';
	import { program as dotProgram } from './atlas-points.pipeline.ts';
	import { compileAhead } from '@workbench/gpu/pipelines';
	import { ChunkReader, overlaps, type Box, type ChunkRef } from '@workbench/arrow/chunks';
	import { extentOf, keyOf, standsOf, type AtlasAssembly, type Identity } from './points.ts';
	import { openingOf, type Opening } from './atlas-opening.ts';
	import type { PointSource } from './source.ts';
	import { untrack } from 'svelte';
	import { themeRgba } from '@workbench/gpu/theme-colours';
	import { packed, paint, tally } from './codes.ts';
	import { Arrivals } from './arrivals.ts';
	import { clusterNames, saidOf, type MapName } from './atlas-names.ts';
	import { groupPlaces, type GroupPlace } from './atlas-regions.ts';
	import {
		AtlasState,
		buildKeyIndex,
		KeyIndex,
		hiddenCodesOf,
		hiddenLabelOf,
	} from './atlas-state.svelte.ts';
	import { gpuUnsupportedReason } from '@workbench/gpu/gpu-support';
	import { addToGrid, buildGrid, nearestIndex, type SpatialGrid } from './atlas-grid.ts';
	import { ATLAS_PALETTE, DIM_ALPHA, hexToRgb, buildHuePalette, type Rgb } from './atlas-colors.ts';
	import { ST_DIMMED, ST_HIDDEN, ST_NOISE, ST_NORMAL, standsBack } from './atlas-order.ts';
	import { indicesInPolygon, type Pt } from './atlas-geometry.ts';
	import { indicesInCells, type ThumbPlacement } from './atlas-thumbs.ts';
	import type { Picture, ThumbsInput } from './atlas-thumb-loader.ts';
	import PointCard from './PointCard.svelte';
	import AtlasLegend from './AtlasLegend.svelte';
	import NumberLegend from './NumberLegend.svelte';
	import { numberColours, numberRange } from './atlas-numbers.ts';
	import {
		codesNow,
		buildClusterLegend,
		clusterStats as buildClusterStats,
		buildCategoryLegend,
		channelLabel,
		type CategoryChannel,
		type Ranking,
		Ranks,
	} from './atlas-legend.ts';
	import { Button } from '@ui-kit/core/button';
	import { Spinner } from '@ui-kit/core/spinner';
	import { appearance } from '@ui-kit/core/appearance';

	/** Whether a data position lies in a cell whose dots are left out under its picture. */
	type Covered = (x: number, y: number) => boolean;

	/** How wide the map is from which its legend stands open until the reader says otherwise, CSS px: narrower, it takes a
	 *  quarter of the map and more from the points. */
	const LEGEND_OPEN_PX = 960;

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
		channelName = channelLabel,
		mode = $bindable('pan'),
		pointSize = $bindable(0),
		filterAlpha = $bindable(DIM_ALPHA),
		legendOpen = $bindable(null),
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
		/** What a channel or a number is called on screen. */
		channelName?: (name: string) => string;
		/** What a drag does: `pan` moves the map, `lasso` selects what it is drawn round. Shift held does the other. */
		mode?: AtlasTool;
		/** The points' size, 0 for the map's own. */
		pointSize?: number;
		/** How visible the points a filter or a selection leaves out are, 0 to 160. */
		filterAlpha?: number;
		/** Whether the legend shows, as the reader chose; null while they have not, when a wide map shows it. */
		legendOpen?: boolean | null;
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

	let scatter = $state<GpuScatter | null>(null);

	/** What the map's last read threw; null while none failed. */
	let error = $state.raw<unknown>(null);
	let loading = $state(true);
	let pts = $state.raw<Points | null>(null);
	let x = $state.raw<Float32Array | null>(null);
	let y = $state.raw<Float32Array | null>(null);
	/** The box every point known lies in. */
	let extent = $state.raw<Box>({ minX: 0, minY: 0, maxX: 1, maxY: 1 });
	/** What the camera opens on and a fit goes back to: the points of the source `of` but for the strays, once enough of
	 *  them are in to tell (`atlas-opening.ts`). */
	let home = $state.raw<(Opening & { of: string }) | null>(null);
	let grid = $state.raw<SpatialGrid | null>(null); // uniform bucket index for hover

	// hover popover
	let hoverIndex = $state<number | null>(null);
	/** How many points the picture under the cursor stands for (1 over a dot). */
	let hoverStandsFor = $state(1);
	let hoverAt = $state.raw<Pointed['at']>({ x: 0, y: 0 });

	// scatter size
	let mapW = $state(0);
	const legendShown = $derived(legendOpen ?? mapW >= LEGEND_OPEN_PX);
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
	/** Which load is current: a load superseded while it waited lets go of everything it started. */
	let loadSeq = 0;
	/** What arrived of the points and is not shown yet. */
	let arriving: Arrivals | null = null;
	/** The least time between two showings of a whole space's arrived points, while more are on their way: a showing of a
	 *  million points takes some 100 ms on a workstation. */
	const ARRIVALS_EVERY_MS = 250;
	/** The ranges the scatter writes to its buffers alone, numbered so each arrival is written once. */
	let arrivals = $state.raw<{ seq: number; ranges: readonly (readonly [number, number])[] } | null>(
		null,
	);

	/** The runs of points the scatter draws, `[from, to)` in order: those arrived, none of the rest. */
	let spans = $state.raw<[number, number][] | null>(null);
	/** How many of the space's points have arrived (a sum over the drawn runs): all of them once every chunk in view
	 *  has. */
	const arrived = $derived(
		spans ? spans.reduce((n, [from, to]) => n + to - from, 0) : (pts?.count ?? 0),
	);

	/** When the read behind what the map shows began: a space's load (its manifest, then its chunks), or the first
	 *  fetch of chunks a moved view wants, kept until the last of those arrives and is shown; null while none is out.
	 *  `readMs` is how long that read took to the latest arrival shown, for the panel's footer. */
	let askedAt: number | null = null;
	/** Whether every chunk the view asks for has arrived, or was refused. */
	let viewFilled = $state(false);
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

	const NONE = new Uint32Array(0);
	/** How many points the camera opened without: those outside the box it opened on that its view does not reach either. */
	let fitted = $state.raw<Box | null>(null);
	const outside = $derived.by((): number => {
		const [xs, ys, view] = [x, y, fitted];
		if (!xs || !ys || !view || !home) return 0;
		return home.outside.reduce(
			(n, i) =>
				n + Number(!overlaps({ minX: xs[i]!, maxX: xs[i]!, minY: ys[i]!, maxY: ys[i]! }, view)),
			0,
		);
	});

	/** Have the camera open on `opening`, of the source `of`; the same box again changes nothing. */
	function openOn(of: string, opening: Opening): void {
		if (home?.of !== of || !sameBox(home.box, opening.box)) home = { of, ...opening };
	}

	/** Open on what `assembly` holds but for the strays: a sampled space's sample tells them from the start; a whole one's
	 *  points once every one is in, since a camera closing in on the first of them would never ask for the rest. */
	function openOnPoints(assembly: AtlasAssembly, universe: string, p: Points): void {
		if (assembly.sampled) {
			if (home?.of !== universe)
				openOn(universe, openingOf(p.x, p.y, assembly.box, null, p.sample?.count));
		} else if (arrived >= (p.total ?? p.count))
			openOn(universe, openingOf(p.x, p.y, assembly.box, p.loaded));
		else if (home?.of !== universe || assembly.manifest.box === null)
			openOn(universe, { box: assembly.box, outside: NONE });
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
		// Where the manifest bounds no chunk the extent grows with the points, and the hover's buckets are laid over it afresh
		// when it does: the points bound most of it once the first chunks are in, so it is laid again while few have arrived.
		const grown = !assembly.sampled && !sameBox(assembly.box, extent);
		if (grown) extent = assembly.box;
		for (const [from, to] of ranges) {
			if (grid && !grown) addToGrid(grid, p.x, p.y, from, to);
			keys.add(p, from, to);
		}
		if (grown) grid = buildGrid(p.x, p.y, extent);
		arrivals = { seq: (arrivals?.seq ?? 0) + 1, ranges };
		// A sampled space hides the sample points a chunk holds, so its runs are read again from what is drawn (a few
		// hundred thousand flags at most); a whole one only gains runs.
		spans = assembly.sampled ? spansOf(p.loaded) : withRanges(spans ?? [], ranges);
		place(p);
		atlas.resetForSpace(keys, universe, assembly);
		openOnPoints(assembly, universe, p);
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
		viewFilled = false;
		// Finding a shown space's chunks again keeps the map (and its camera) on screen meanwhile.
		if (!refound) loading = true;
		error = null;
		reader?.dispose();
		reader = null;
		shown = null;
		letGo();
		arriving?.stop();
		if (detailTask !== null) clearTimeout(detailTask);
		detailTask = null;
		if ('points' in from) {
			const { points, name } = from;
			extent = extentOf(points);
			openOn(name, openingOf(points.x, points.y, extent, points.loaded));
			askedAt = null;
			readMs = null;
			sampledOf = null;
			show(points, points, name, extent);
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
			// opens before any point arrives; else the sample's, or what the points bound as they arrive. It settles once on
			// all but the strays, until the reader moves it. The same universe found afresh leaves it where the reader put it.
			extent = assembly.box;
			const held = assembly.points();
			show(held, assembly, universe, extent);
			openOnPoints(assembly, universe, held);
			if (askedAt !== null) readMs = performance.now() - askedAt;
			sampledOf = assembly.sampled ? assembly.manifest.count : null;
			// A selection the same points kept is told again; a new universe starts with none.
			onselection?.();
			const showing = new Arrivals(
				(ranges, last) => {
					showArrived(assembly, universe, ranges);
					viewFilled = last && !next.outstanding;
					if (askedAt !== null) readMs = performance.now() - askedAt;
					if (last && fetching === 0) askedAt = null;
				},
				{ every: ARRIVALS_EVERY_MS, oneATime: assembly.sampled },
			);
			arriving = showing;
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
					showing.add(range, next.outstanding);
				},
				(_ref, e) => {
					if (reader !== next) return;
					// The table changed since its manifest was read: find its chunks again, once.
					if (isGone(e) && !refound) void load(from, true, true);
					else {
						error = e;
						viewFilled = arrived > 0 && !next.outstanding;
					}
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
				viewFilled = arrived > 0 && !next.outstanding;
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
		arriving?.stop();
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

	/** The channels that say what the points are about, the broadest first. */
	const topics = $derived(pts?.topics ?? []);
	/** What the points can be coloured by: their topics, their cluster where they are grouped, each other channel and each
	 *  number they carry, then nothing. */
	const colours = $derived.by((): { value: ColorBy; label: string }[] => {
		const said = [...Object.keys(pts?.channels ?? {}), ...Object.keys(pts?.numbers ?? {})];
		const option = (name: string) => ({ value: name, label: channelName(name) });
		return [
			...topics.map(option),
			...((pts?.clustered ?? pts?.cluster !== undefined)
				? [{ value: 'cluster', label: 'Cluster' }]
				: []),
			...said.filter((name) => !topics.includes(name)).map(option),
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
	/** The least width the points are fitted in beside the legend: on a narrower map it lies over them. */
	const FREE_PX = 300;
	const right = $derived(
		legendShown && legendDrawn && mapW - LEGEND_PX >= FREE_PX ? LEGEND_PX : MARGIN,
	);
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
	const ranks = new Ranks();
	const UNRANKED: Ranking = { slotOf: new Map(), hues: 0 };
	/** Which hue each group of the colour mode shown takes: a cluster by its id, a channel's value by its code. Null until it
	 *  is told, by when the points stand grey and the legend waits: what was seen in a colour never takes another. */
	const told = $derived.by((): Ranking | null => {
		const p = pts;
		const groups = groupsOf(p, colouredBy);
		if (!p || !groups) return UNRANKED;
		const { codes, labels } = groups;
		const slotOf = ranks.read(
			p.x.buffer,
			colouredBy,
			codes,
			(code) => code < 0 || (labels !== null && !labels[code]),
			{ stands: p.sample ? standsOf(p) : null, settled },
		);
		return slotOf && { slotOf, hues: MAX_DISTINCT };
	});
	const ranking = $derived(told ?? UNRANKED);

	/** The factorized (codes, labels) pair backing a categorical colour mode, read by name from `points.channels`.
	 *  `cluster`/`none` are NOT channels (cluster carries its own noise/#id/hide semantics). */
	function channelFor(p: Points | null, mode: ColorBy): CategoryChannel | null {
		if (!p || mode === 'cluster' || mode === 'none') return null;
		return p.channels?.[mode] ?? null;
	}
	/** The groups a colour mode puts the points in: their codes, and what each is called where that is not its number; null
	 *  where it groups nothing. */
	function groupsOf(
		p: Points | null,
		mode: ColorBy,
	): { codes: ArrayLike<number>; labels: readonly string[] | null } | null {
		if (mode === 'cluster') return p?.cluster ? { codes: p.cluster, labels: null } : null;
		return channelFor(p, mode);
	}

	/** The least and the greatest of the numbers shown as colours; null where none are. */
	const range = $derived(numberRange(pts?.numbers?.[colouredBy]));

	/**
	 * Each point's hue, the category's colour alone: the shader applies the alpha its state derives. Made again only when
	 * the HUE changes (what they are coloured by, the theme, the points, their groups' order), NOT on the filterAlpha
	 * slider and NOT on a selection. A hidden point is the state's to leave out, so `hidden` is no part of it.
	 */
	const colours32 = $derived.by((): Uint32Array | null => {
		const p = pts;
		if (!p) return null;
		const [noise, other] = [packed(NOISE_RGB), packed(OTHER_RGB)];
		const groups = groupsOf(p, colouredBy);
		if (groups) {
			const { slotOf, hues } = ranking;
			const palette = buildHuePalette(Math.min(hues, slotOf.size), isDark).map(packed);
			// One of no group has no place in the order: it is a muted grey.
			return paint(groups.codes, (code) => {
				const slot = slotOf.get(code);
				return slot === undefined ? noise : (palette[slot] ?? other);
			});
		}
		const values = p.numbers?.[colouredBy];
		if (values) {
			const colour = numberColours(range);
			return Uint32Array.from(values, (v) => packed(colour(v) ?? NOISE_RGB));
		}
		// Coloured by nothing, or by a channel whose values are not there: one accent hue.
		return new Uint32Array(p.count).fill(packed(ACCENT_RGB));
	});
	/** The same as the bytes the GPU reads, four a point. */
	const baseRgb = $derived(colours32 === null ? null : new Uint8Array(colours32.buffer));

	/**
	 * Per-point membership state (length count, 1 byte/point). Rebuilt only on
	 * matches / only / selectedIds / hidden / colouredBy / space change — NOT on the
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
	$effect(() => {
		atlas.colouredBy = colouredBy;
	});
	// Told of another selection whatever made it one: a gesture, a filter, a category hidden or shown again.
	let toldOf = untrack(() => atlas.picked);
	$effect(() => {
		const { picked } = atlas;
		if (picked === toldOf) return;
		toldOf = picked;
		untrack(() => onselection?.());
	});

	const memberState = $derived.by((): Uint8Array | null => {
		const p = pts;
		if (!p) return null;
		// Both read once: a million calls cost more than the sets.
		const found = atlas.matches?.mask ?? null;
		const leftOut = atlas.only ? ST_HIDDEN : ST_DIMMED;
		const picked = atlas.hasSelection ? atlas.selectedIds : null;
		const narrowed = found !== null || picked !== null;
		const hidden = hiddenCodes;
		const groups = groupsOf(p, colouredBy);
		const [codes, labels] = [groups?.codes ?? null, groups?.labels ?? null];
		const states = new Uint8Array(p.count);
		for (let i = 0; i < p.count; i++) {
			const code = codes === null ? 0 : codes[i]!;
			// The clusters' noise is one group to hide, whatever its number.
			if (codes !== null && hidden.has(Math.max(code, -1))) states[i] = ST_HIDDEN;
			else if (found !== null && found[i] === 0) states[i] = leftOut;
			else if (picked !== null && !picked.has(i)) states[i] = ST_DIMMED;
			// What was looked for stands in front whatever its group; with nothing looked for, one of no group stands back.
			else if (narrowed || codes === null) states[i] = ST_NORMAL;
			else states[i] = code < 0 || (labels !== null && !labels[code]) ? ST_NOISE : ST_NORMAL;
		}
		return states;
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

	/** Whether the points there are to tell the groups by are in: a sampled map's sample, else all of them, or all the view
	 *  asks for, where the reader came closer before the rest had come: those come when they are looked at, and what was
	 *  told by then stands. */
	const settled = $derived(
		pts !== null &&
			(pts.loaded === undefined ||
				pts.sample !== undefined ||
				viewFilled ||
				arrived >= (pts.total ?? pts.count)),
	);

	// ── the regions' names and the marked points ─────────────────────────────
	/** What each cluster is called: its topic, where the cluster's points agree on one, else its number
	 *  (`atlas-names.ts`). The legend and the hover card say the same. */
	const clusterCalled = $derived(
		pts?.cluster
			? clusterNames(pts.cluster, pts.channels?.[topics[0] ?? ''] ?? null)
			: new Map<number, GroupName>(),
	);
	/** The groupings the regions are named by, the broadest first: the one the legend lists, and after a topic the finer ones
	 *  within it; the topics where it lists none. */
	const namedBy = $derived.by((): ColorBy[] => {
		if (topics.includes(colouredBy)) return topics.slice(topics.indexOf(colouredBy));
		return groupsOf(pts, colouredBy) ? [colouredBy] : [...topics];
	});
	/** Where the groups of each grouping lie, found once the points to tell them by are in, so no name moves under the
	 *  reader's eyes as they come. A sampled map's are the sample's, whatever is read since. */
	let regions = $state.raw<ReadonlyMap<ColorBy, ReadonlyMap<number, GroupPlace>>>(new Map());
	let regionsOf: { points: unknown; within: Box; arrived: number } | null = null;
	$effect(() => {
		const [p, xs, ys, within] = [pts, x, y, home?.box];
		const wanted = groupsOf(pts, colouredBy) ? [...new Set([...namedBy, colouredBy])] : namedBy;
		if (!p || !xs || !ys || !within || !settled) return;
		untrack(() => {
			const now = { points: p.x.buffer, within, arrived: p.sample ? 0 : arrived };
			const same =
				regionsOf?.points === now.points &&
				regionsOf.within === now.within &&
				regionsOf.arrived === now.arrived;
			const held = same ? regions : new Map<ColorBy, ReadonlyMap<number, GroupPlace>>();
			const missing = wanted.filter((mode) => !held.has(mode));
			regionsOf = now;
			if (missing.length === 0) return;
			const stands = p.loaded ? standsOf(p) : null;
			const found = missing.flatMap((mode) => {
				const groups = groupsOf(p, mode);
				if (!groups) return [];
				const places = groupPlaces(groups.codes, xs, ys, within, stands);
				// Those that carry no value are no group, wherever they lie.
				for (const code of places.keys())
					if (groups.labels && !groups.labels[code]) places.delete(code);
				return [[mode, places] as const];
			});
			regions = new Map([...held, ...found]);
		});
	});
	/** The regions' names, a level each of `namedBy`. */
	const mapNames = $derived(namedBy.map(namesOf));
	function namesOf(mode: ColorBy): MapName[] {
		const [groups, places, rgb, states] = [
			groupsOf(pts, mode),
			regions.get(mode),
			baseRgb,
			memberState,
		];
		if (!groups || !places || !rgb || !states) return [];
		// With the filter's matches alone drawn, a region none of them is of has no name.
		const drawn = atlas.only && atlas.matches ? tally(groups.codes, atlas.matches.mask) : null;
		const off = mode === colouredBy ? hiddenCodes : new Set<number>();
		return [...places].flatMap(([code, place]) => {
			const called = calledIn(groups, code);
			const i = place.nearest;
			if (!called || called.text === '') return [];
			const hidden = drawn === null ? states[i] === ST_HIDDEN : !drawn.has(code) || off.has(code);
			if (hidden) return [];
			return [{ ...place, ...called, rgb: [rgb[i * 4]!, rgb[i * 4 + 1]!, rgb[i * 4 + 2]!] }];
		});
	}
	/** What the group `code` of `groups` is called. */
	function calledIn(
		{ labels }: { labels: readonly string[] | null },
		code: number,
	): GroupName | undefined {
		return labels ? { text: labels[code] ?? '', number: null } : clusterCalled.get(code);
	}
	/** Where the groups shown in colour lie: a row of the legend goes to its own. */
	const shownRegions = $derived(regions.get(colouredBy));
	function goTo(code: number): void {
		const place = shownRegions?.get(code);
		const groups = groupsOf(pts, colouredBy);
		if (!place || !groups) return;
		showAgain(code);
		scatter?.goTo(place.box, saidOf(calledIn(groups, code) ?? { text: '', number: null }));
	}
	/** The point `i` as the scatter marks it. */
	const markAt = (i: number): { x: number; y: number; rgb: [number, number, number] } | null => {
		const [mx, my] = [x?.[i], y?.[i]];
		if (mx === undefined || my === undefined || !baseRgb) return null;
		return { x: mx, y: my, rgb: [baseRgb[i * 4]!, baseRgb[i * 4 + 1]!, baseRgb[i * 4 + 2]!] };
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
	/** The hovered point, and whether its colour is its group's own: only then is the rest of the map dimmed beside that
	 *  group, since a grey is many groups' or none's. */
	const hoveredMark = $derived.by(() => {
		const mark = hoverIndex === null ? null : markAt(hoverIndex);
		if (mark === null || hoverIndex === null) return null;
		const code = groupsOf(pts, colouredBy)?.codes[hoverIndex];
		const slot = code === undefined ? undefined : ranking.slotOf.get(code);
		return { ...mark, grouped: slot !== undefined && slot < ranking.hues };
	});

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
	const categoryChannel = $derived(channelFor(pts, colouredBy));
	/** What the legend counts: the points picked, as they were when they were, since a map drawn from its sample holds them
	 *  only while they are in view; else those held that the filter leaves lit, or every one held. */
	const counted = $derived.by(() => {
		const picked = atlas.hasSelection ? atlas.picked : null;
		if (picked === null)
			return {
				cluster: pts?.cluster,
				channel: categoryChannel,
				visible: atlas.matches?.mask ?? null,
				loaded: pts?.loaded,
			};
		const own = picked.channels[colouredBy];
		return {
			cluster: picked.cluster ?? undefined,
			channel:
				own && categoryChannel
					? { codes: codesNow(own, categoryChannel), labels: categoryChannel.labels }
					: null,
			visible: null,
		};
	});
	const legendFiltered = $derived(atlas.hasSelection || atlas.matches !== null);
	const clusterRows = $derived(
		counted.cluster && colouredBy === 'cluster'
			? buildClusterLegend(counted.cluster, ranking, counted.visible, isDark, counted.loaded)
			: [],
	);
	const clusterStatsValue = $derived(
		buildClusterStats(counted.cluster, counted.visible, counted.loaded),
	);
	const categoryRows = $derived(
		buildCategoryLegend(counted.channel, ranking, counted.visible, isDark, counted.loaded),
	);
	const categoryTotal = $derived(
		categoryChannel?.labels.filter((label) => label !== '').length ?? 0,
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
	function pickIndex(qx: number, qy: number, covered: Covered, reach: number): number | null {
		const xs = x;
		const ys = y;
		if (!grid || !xs || !ys || covered(qx, qy)) return null;
		const loaded = pts?.loaded;
		const states = pointState;
		return nearestIndex(grid, xs, ys, qx, qy, {
			skip: (i) =>
				(loaded !== undefined && loaded[i] !== 1) ||
				states?.[i] === ST_HIDDEN ||
				covered(xs[i]!, ys[i]!),
			back: (i) => standsBack(states?.[i] ?? ST_NORMAL),
			reach,
		});
	}

	// ── GpuScatter callbacks ──────────────────────────────────────────────────
	const pointOf = ({ x, y, over, covered, reach }: Pointed): number | null =>
		over?.index ?? pickIndex(x, y, covered, reach);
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
		return { key: keyOf(identity), identity, rowid: pts?.rowid?.[index] ?? null };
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
	}

	/** Select a whole cluster, picked in the legend. */
	function pickCluster(id: number): void {
		const cl = pts?.cluster;
		if (!cl) return;
		showAgain(id);
		atlas.selectCluster(id, cl);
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
		atlas.setSelectedIndices(idx, { by: colouredBy, label: hiddenLabelOf(code, modeLabels) });
	}

	/** A press anywhere on the map or its legend gives the map the focus, and Escape then clears the selection, before it closes anything of the page's. */
	const clears = (node: HTMLElement): (() => void) =>
		on(node, 'keydown', (event) => {
			if (!pressed(event, ATLAS_KEYS.clear) || event.defaultPrevented || controlTakes(event))
				return;
			if (!atlas.hasSelection) return;
			event.preventDefault();
			atlas.clearSelection();
		});

	/** The map in words, for a reader who does not see it. */
	const described = $derived.by((): string => {
		const n = (pts?.total ?? pts?.count ?? 0).toLocaleString();
		const by = colouredBy === 'none' ? '' : `, coloured by ${channelName(colouredBy)}`;
		return `Map of ${n} points${by}`;
	});

	// What a toolbar and a footer may say of the map, told as values whenever they change, so nothing the map owns is drawn
	// after it is gone.
	const facts = $derived.by((): MapFacts => {
		const total = pts?.total ?? pts?.count ?? 0;
		return {
			drawing: error === null && pts !== null && !gpuReason,
			arrived,
			total,
			sampledOf,
			lit: atlas.matches?.count ?? null,
			near:
				nearMarks === null
					? null
					: { shown: nearMarks.marks.length, asked: atlas.near?.keys.length ?? 0 },
			outside: {
				points: Math.round(outside * (pts?.sample?.each ?? 1)),
				about: pts?.sample !== undefined,
			},
			ms: readMs,
			colours,
			colouredBy,
			legendShown,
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
		{@attach clears}
		data-map
		tabindex="-1"
		class="@container relative h-full min-h-0 outline-none"
	>
		{#if gpuReason}
			{@render undrawn({ kind: 'unsupported', reason: gpuReason })}
		{:else if loading || !x || !y || !pts || !baseRgb || !pointState}
			<div class="grid h-full place-items-center">
				<Spinner showLabel label="Loading the map…" />
			</div>
		{:else}
			{#if mapW > 0 && mapH > 0 && home}
				<GpuScatter
					bind:this={scatter}
					{x}
					{y}
					{home}
					label={described}
					{baseRgb}
					state={pointState}
					{filterAlpha}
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
					focus={focusXY}
					onFocused={oncentred}
					onMoved={() => {
						if (centreOn) oncentred?.(centreOn.seq);
					}}
					insets={fitInsets}
					{thumbs}
					thumbPlacement={placement}
					onView={(box) => (viewBox = box)}
					onFit={(box) => (fitted = box)}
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
				colouredBy,
				rgb: told === null ? null : (hoveredMark?.rgb ?? null),
				channelName,
			}}
			{#if card}{@render card(hovered)}{:else}<PointCard {hovered} />{/if}

			{@render over?.()}

			<!-- legend / distribution (clickable → select); on a narrow map only when asked for -->
			<div class={legendShown ? 'contents' : 'hidden'}>
				{#if range}
					<NumberLegend title={channelName(colouredBy)} {range} />
				{/if}
				<AtlasLegend
					waiting={told === null}
					legendMode={colouredBy}
					{clusterRows}
					clusterNames={clusterCalled}
					{categoryRows}
					clusterStats={clusterStatsValue}
					categoryTitle={channelName(colouredBy)}
					{categoryTotal}
					{legendFiltered}
					noneCalled={topics.includes(colouredBy) ? 'No topic' : 'No value'}
					hidden={hiddenCodes}
					{isDark}
					regions={shownRegions}
					onGo={goTo}
					onPickCluster={pickCluster}
					onPickCategory={pickCategory}
					onToggleHidden={(code) => atlas.toggleHidden(colouredBy, hiddenLabelOf(code, modeLabels))}
					onShowAll={() => atlas.showAll(colouredBy)}
				/>
			</div>
		{/if}
	</div>
{/if}
