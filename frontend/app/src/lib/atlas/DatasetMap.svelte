<script lang="ts">
	/**
	 * The dataset's embedding map, drawn by the dock's Atlas panel: the shared map (`@workbench/atlas`) over the points the
	 * viewer answers, with what is the workbench's own around it: which projections are built, the rows of a selection or
	 * of a point pressed (read by their stable row id), each item's name and picture, and what the panel's toolbar and
	 * footer say.
	 *
	 * Everything is read from the viewer's atlas doors as the person (`#lib/api/atlas.api.ts`).
	 */
	import { AtlasMap, channelLabel, DIM_ALPHA } from '@workbench/atlas';
	import type { AtlasTool, Identity, MapFacts, MapPoint, PointSource } from '@workbench/atlas';
	import { Rows } from '@workbench/arrow/rows';
	import type { AtlasSpace, Hit } from '@workbench/explorer-api';
	import { activeView } from '@workbench/explorer-api/descriptor';
	import { atlasChunk, atlasManifest, atlasRows, atlasStatus } from '#lib/api/atlas.api.ts';
	import { mediaLinks } from '#lib/api/media.api.ts';
	import { counted } from '#lib/words.ts';
	import { bothCuts, matching, selectionListed, type Cut } from '#lib/dock/panel-footer.ts';
	import ReadFailure from '#lib/dock/ReadFailure.svelte';
	import { MAP_ROWS_MAX } from '#lib/explore/explore.svelte.ts';
	import { SEND_TASK_CAP } from '#lib/explore/send.ts';
	import { hitKey } from '#lib/explore/utils.ts';
	import { itemName } from '#lib/item-name.ts';
	import { outsideNote, type AtlasMapState } from './atlas-tools.ts';
	import type { Lit } from './lit.svelte.ts';
	import MapNote from './MapNote.svelte';
	import AtlasTooltip from './AtlasTooltip.svelte';
	import { crossFilter } from './cross-filter.svelte.ts';
	import { pointItem, thumbSource } from './pictures.ts';

	let {
		lit,
		active = null,
		onopen,
		centreOn = null,
		onCentred,
		onSeedSearch,
		onSelectionHits,
		mode = $bindable('pan'),
		pointSize = $bindable(0),
		filterAlpha = $bindable(DIM_ALPHA),
		legendOpen = $bindable(null),
		onstate,
	}: {
		/** What the panel lights on the map, and what is to be said of it. */
		lit: Lit | null;
		/** The item open, whose point is ringed and named. */
		active?: Hit | null;
		/** Told the item of a point pressed, once it is read. */
		onopen: (hit: Hit) => void;
		/** A row the map centres its camera on once its point is in (`key` as `hitKey` makes it), numbered so each
		 *  request moves the camera once: the row a link opened. */
		centreOn?: { key: string; seq: number } | null;
		/** Told the request is done: the camera was moved for it, or it will not be. */
		onCentred?: (seq: number) => void;
		/** Promote the current map selection to a search (by stable `_rowid`). */
		onSeedSearch?: (shown: number[], whole: number[]) => void;
		/** Told the selection's rows, and how many points it holds. */
		onSelectionHits?: (hits: Rows, total: number) => void;
		/** What a drag does: the panel's toolbar sets it (`AtlasTools.svelte`), as it does the three below. */
		mode?: AtlasTool;
		pointSize?: number;
		filterAlpha?: number;
		legendOpen?: boolean | null;
		/** Told what the panel's toolbar and footer say of the map, as a value, each time it changes; null once the map
		 *  is gone. */
		onstate?: (state: AtlasMapState | null) => void;
	} = $props();

	// The dataset descriptor — every space/channel/identity read routes through
	// it, so the map names no corpus column. Loaded by the root layout before any
	// route renders, so it's resolved here.
	const view = activeView();
	const map = crossFilter.map;

	let facts = $state.raw<MapFacts | null>(null);

	// ── the projections, and the points of the one shown ─────────────────────
	// Keep the shown space valid for THIS dataset: if the persisted/default space
	// isn't one the descriptor declares, fall back to the first declared space.
	$effect(() => {
		const spaces = view.atlasSpaces;
		if (spaces.length > 0 && !spaces.some((s) => s.name === crossFilter.space)) {
			crossFilter.space = spaces[0]!.name;
		}
	});

	// Whether this dataset declares any atlas spaces at all. When it doesn't
	// (e.g. a corpus with no projections), the whole view degrades to an empty
	// state and NEVER fetches /api/atlas/* — no spurious 404s.
	const hasAtlas = $derived(view.atlasSpaces.length > 0);

	const space = $derived(crossFilter.spaceOf(view));

	// Which declared spaces are built (their x column holds rows), read before any points: it gates each
	// space's tab, and a space with nothing projected is the map's empty state, with no points asked for.
	const status = $derived(hasAtlas ? atlasStatus({ dataset: view.id, space }) : null);
	const builtSpaces = $derived<Record<string, boolean>>(status?.current?.spaces ?? {});
	/** Whether the space shown has nothing projected yet; undefined while the status is read. */
	const unbuilt = $derived(
		status?.current ? !(status.current.spaces?.[space] ?? status.current.projected) : undefined,
	);

	/** The points of the space shown, once it is known to be built. */
	const source = $derived.by((): PointSource | null => {
		const table = view.atlasSpace(space)?.table;
		if (unbuilt !== false || table === undefined) return null;
		const at = { dataset: view.id, space };
		return {
			name: `${at.dataset}\u0000${at.space}`,
			// The manifest is one read of the page, which its other readers may be waiting on, so no map's going gives it up.
			open: async (_signal, again) => {
				const read = atlasManifest(at);
				if (again) await read.refresh().catch(() => {});
				return await read;
			},
			chunk: atlasChunk(at.dataset, at.space, table),
		};
	});

	export function switchSpace(next: AtlasSpace): void {
		if (spaceTabs.find((t) => t.value === next)?.disabled) return; // gated until built
		crossFilter.space = next;
	}

	// The first declared space stays selectable; the rest are gated until the status says their projection is built.
	const spaceTabs = $derived<AtlasMapState['spaceTabs']>(
		view.atlasSpaces.map((s, i) => {
			const disabled = i > 0 && !(builtSpaces[s.name] ?? false);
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

	// ── the rows of a selection, and the item of a point pressed ─────────────
	/** The rows of what is selected: being read, or why they could not be. */
	let rowsReading = $state(false);
	let rowsError = $state.raw<unknown>(null);
	/** Numbers their reads, so an answer a later selection overtook is dropped. */
	let rowsSeq = 0;
	/** The point pressed whose item is being read, ringed at once, and why it could not be; null once it is open. */
	let opening = $state.raw<{ point: MapPoint; error: unknown } | null>(null);
	// Opened from elsewhere meanwhile, that is the item the reader is at.
	$effect(() => {
		void active;
		opening = null;
	});

	/** Read the rows of what is selected: the first of them, while the whole selection stays lit on the map. */
	async function readSelection(): Promise<void> {
		const seq = ++rowsSeq;
		rowsReading = false;
		rowsError = null;
		const total = map.selectedCount;
		const ids = map.selectedRowids(MAP_ROWS_MAX);
		if (total === 0 || ids === null) {
			// Points that carry no row id have no rows to list: nothing stays selected.
			if (ids === null) map.clearSelection();
			onSelectionHits?.(Rows.empty(), 0);
			return;
		}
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
		onSelectionHits?.(hits, failed === null ? total : 0);
	}

	/** Read the item of `point` and open it, unless another is opened first. */
	async function openPoint(point: MapPoint): Promise<void> {
		if (point.rowid === null) return;
		const asked = { point, error: null };
		opening = asked;
		try {
			const rows = await atlasRows([point.rowid]);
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
		if (rowsError !== null)
			return {
				what: 'The rows of the selection could not be read.',
				error: rowsError,
				again: () => void readSelection(),
			};
		return lit?.failure ? { what: 'What matches could not be found.', ...lit.failure } : null;
	});

	export function clearSelection(): void {
		map.clearSelection();
	}

	export function seedSearch(): void {
		const [shown, whole] = [map.selectedRowids(), map.gestureRowids()];
		if (shown?.length && whole) onSeedSearch?.(shown, whole);
	}

	// ── what the points are called and pictured by ───────────────────────────
	/** The item open (the one in the player or the table), or the point pressed, from the press on. */
	const ringed = $derived.by((): { key: string; name: string } | null => {
		if (opening !== null) return { key: opening.point.key, name: '' };
		if (active === null) return null;
		// A row a link opened may carry its keys alone, whose id is no name: the ring marks it, and the player says it.
		const name = itemName(view, active);
		const named = !name.startsWith(String(active[view.docKeyField]));
		return { key: hitKey(active), name: named ? name : '' };
	});

	/** What this dataset's points are drawn with when the switch is on, or why they cannot be. */
	const pictures = $derived(thumbSource(view));
	/** Whether the switch is on: only for a dataset that has pictures to show. */
	const picturesOn = $derived(pictures.role !== null && crossFilter.picturesOn(view.id));
	const pictureOf = $derived.by(() => {
		if (!picturesOn) return null;
		const [from, dataset] = [pictures, view.id];
		return (identity: Identity) => {
			const item = pointItem(from, identity, view);
			return item === null
				? null
				: { key: JSON.stringify(item), sign: () => mediaLinks.resolve(dataset, item) };
		};
	});

	// ── what the panel says of the map ───────────────────────────────────────
	// Handed up as a value whenever it changes: the panel draws its own tools from it (`AtlasTools.svelte`).
	const settled = $derived(facts !== null && facts.arrived >= facts.total && !lit?.finding);
	/** How many points there are, and how many of them are lit. */
	function pointsSaid(f: MapFacts): string[] {
		const points =
			(f.arrived < f.total ? `${f.arrived.toLocaleString()} of ` : '') + counted(f.total, 'point');
		if (lit?.finding) return [points, 'finding what matches…'];
		if (f.lit === null) return [points];
		if (f.arrived < f.total && f.sampledOf === null)
			return [
				points,
				`${(lit?.matches?.matched ?? f.lit).toLocaleString()} ${lit?.does ?? 'match'}`,
			];
		return lit?.matches
			? [matching(lit.matches, lit.does)]
			: [`${f.lit.toLocaleString()} of ${counted(f.total, 'point')} lit`];
	}
	/** The matches with no point: a row this projection does not place. Points of a sample are not all drawn, so nothing is
	 *  told by theirs. */
	function unplaced(f: MapFacts): Cut | null {
		if (!settled || f.sampledOf !== null || f.lit === null || !lit?.matches) return null;
		const missing = lit.matches.matched - f.lit;
		return missing <= 0
			? null
			: {
					text: `${missing.toLocaleString()} not on this map`,
					detail: `${counted(missing, 'match', 'matches')} have no place in this projection, so no point is lit for them.`,
				};
	}
	const footerOf = (f: MapFacts, selected: number): AtlasMapState['footer'] => ({
		shown: [
			...pointsSaid(f),
			...(selected > 0
				? [
						`${selected.toLocaleString()} selected${f.sampledOf !== null ? ' of the points drawn' : ''}`,
					]
				: []),
			...(f.near !== null
				? [`${f.near.shown} of ${counted(f.near.asked, 'similar item')} lit`]
				: []),
		].join(' · '),
		cut: bothCuts(
			f.sampledOf !== null
				? {
						text: `Drawn from a sample of ${counted(f.sampledOf, 'point')}`,
						detail: `A sample of the ${counted(f.sampledOf, 'point')} is drawn; zoom in and the points in view fill in. A selection counts the points that were drawn when it was made.`,
					}
				: null,
			bothCuts(
				bothCuts(lit?.cut ?? null, unplaced(f)),
				selectionListed(MAP_ROWS_MAX, selected, SEND_TASK_CAP),
			),
		),
		notes: outsideNote(f),
		ms: f.ms === null && !lit?.ms ? null : Math.max(f.ms ?? 0, lit?.ms ?? 0),
		settling: !settled,
	});
	const mapState = $derived.by((): AtlasMapState => {
		const selectionCount = map.selectedCount;
		const drawing = hasAtlas && !unbuilt && facts !== null && facts.drawing;
		return {
			drawing,
			spaceTabs,
			colorOptions: facts?.colours ?? [],
			colouredBy: facts?.colouredBy ?? 'none',
			pictures,
			picturesOn,
			selectionCount,
			selectionRows: rowsReading ? 'reading' : rowsError === null ? 'read' : 'failed',
			legendShown: facts?.legendShown ?? false,
			lit: facts !== null && facts.lit !== null,
			footer: drawing && facts !== null ? footerOf(facts, selectionCount) : null,
		};
	});
	$effect(() => onstate?.(mapState));
	$effect(() => () => onstate?.(null));
</script>

{#if !hasAtlas}
	<div class="text-muted-foreground grid h-full place-items-center p-6 text-center text-sm">
		This dataset has no embedding map.
	</div>
{:else if status?.error && !status.current}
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
{:else}
	<AtlasMap
		{source}
		atlas={map}
		active={ringed}
		{centreOn}
		oncentred={onCentred}
		onselection={() => void readSelection()}
		onpress={(point) => void openPoint(point)}
		pictures={pictureOf}
		placement={crossFilter.picturePlacement}
		bind:mode
		bind:pointSize
		bind:filterAlpha
		bind:legendOpen
		onfacts={(next) => (facts = next)}
	>
		{#snippet card(hovered)}
			<AtlasTooltip {hovered} source={pictures} />
		{/snippet}
		{#snippet instead(why)}
			{#if why.kind === 'unsupported'}
				<div
					class="text-muted-foreground flex h-full flex-col items-center justify-center gap-1 px-6 text-center text-sm"
				>
					<span class="text-destructive">{why.reason}</span>
					<span
						>The embedding map draws with WebGPU. Search, the tree and the graph's table work
						without it.</span
					>
				</div>
			{:else}
				<div class="grid h-full place-items-center">
					<ReadFailure
						what="The embedding map could not be loaded."
						error={why.error}
						onretry={why.again}
					/>
				</div>
			{/if}
		{/snippet}
		{#snippet over()}
			<MapNote
				failure={refused}
				blank={map.only && (lit?.matches ? lit.matches.matched === 0 : settled && facts?.lit === 0)}
				legend={facts?.legendShown ?? false}
			/>
		{/snippet}
	</AtlasMap>
{/if}
