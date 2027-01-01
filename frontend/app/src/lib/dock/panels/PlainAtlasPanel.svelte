<script lang="ts">
	/**
	 * The Atlas of a table nobody stamped, from the columns a person picked (`#lib/plain/setup.ts`): each row
	 * placed by two numeric columns, or by a vector column the viewer projects to two dimensions, coloured
	 * and labelled by the columns chosen. Until it is set up, the panel is its set-up form
	 * (`#lib/plain/SetupForm.svelte`), filled in where the schema suggests exactly one answer.
	 *
	 * The table's filters are the Rows panel's (`#lib/plain/TableFilters.svelte`), and every row they and the search's
	 * words find is lit on the map, the rest dimmed or not drawn.
	 *
	 * It is drawn by the same map as the stamped atlas (`@workbench/atlas`), over points it holds in memory:
	 * lasso and pan, a legend whose category selects its points, a hovered point's label, and a clicked
	 * point opened in full in the Row panel. A table past the viewer's cap is drawn from an evenly spaced
	 * sample, and the panel's footer says so. A set-up naming a column the table no longer holds is reported, with
	 * the way to set it up again, and nothing is read for it.
	 */
	import { untrack } from 'svelte';
	import { Hand, Lasso, List as ListIcon, Settings2 } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { Spinner } from '@ui-kit/core/spinner';
	import {
		ATLAS_KEYS,
		AtlasMap,
		clearSelection,
		clearsSelection,
		spreadHeld,
		Statistics,
	} from '@workbench/atlas';
	import type { AtlasTool, MapFacts, PointSource } from '@workbench/atlas';
	import { derivedPoints, tableProfile } from '#lib/api/derived.api.ts';
	import { outsideNote } from '#lib/atlas/atlas-tools.ts';
	import { tableColumns } from '#lib/api/datasets.api.ts';
	import { tableMatches } from '#lib/api/matches.api.ts';
	import MapNote from '#lib/atlas/MapNote.svelte';
	import OnlyMatches from '#lib/atlas/OnlyMatches.svelte';
	import type { OtherChip } from '#lib/explore/filters/Filters.svelte';
	import { goneFilters } from '#lib/explore/filters/filters.ts';
	import TableFilters from '#lib/plain/TableFilters.svelte';
	import MapPanes from '#lib/atlas/MapPanes.svelte';
	import OpenSelection from '#lib/atlas/OpenSelection.svelte';
	import SelectionSwitch from '#lib/atlas/SelectionSwitch.svelte';
	import { selectionPane } from '#lib/atlas/selection-pane.svelte.ts';
	import StatisticsButton from '#lib/atlas/StatisticsButton.svelte';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import PointerCard from '@workbench/gpu/PointerCard.svelte';
	import { gpuUnsupportedReason } from '@workbench/gpu/gpu-support';
	import NoTable from '#lib/plain/NoTable.svelte';
	import SetupForm from '#lib/plain/SetupForm.svelte';
	import FitItem from '#lib/dock/FitItem.svelte';
	import FitTip from '#lib/dock/FitTip.svelte';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import { counted } from '#lib/words.ts';
	import {
		bothCuts,
		extentCut,
		matching,
		notesCut,
		type FooterFields,
	} from '#lib/dock/panel-footer.ts';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import FilterChip from '#lib/dock/FilterChip.svelte';
	import SendAction from '#lib/explore/components/send-action.svelte';
	import { plain } from '#lib/plain/plain.svelte.ts';
	import { shortcuts } from '#lib/shell/shortcuts.svelte.ts';
	import type { AtlasSetup } from '#lib/api/setups.ts';
	import { missingColumns } from '#lib/plain/setup.ts';
	import { qualifiedTable } from '#lib/qualified-table.ts';
	import ReadFailure from '#lib/dock/ReadFailure.svelte';
	import RowPanel from './RowPanel.svelte';
	import { writtenVersion } from '#lib/api/reading.ts';

	const atlas = plain.map;
	const facts = $derived(plain.facts);
	const table = $derived(plain.table);
	const info = $derived(facts && table ? (facts.tables[table] ?? null) : null);
	const setup = $derived(plain.setups.atlas);
	const missing = $derived(
		setup && info
			? missingColumns(
					setup,
					info.columns.map((c) => c.name),
				)
			: [],
	);
	const args = $derived(
		facts && table && info ? { dataset: facts.id, table, version: writtenVersion(info) } : null,
	);
	const editing = $derived(plain.editing.atlas || setup === undefined);
	const profile = $derived(args && editing ? tableProfile(args) : null);

	let gpuReason = $state<string | null | undefined>(undefined);
	void gpuUnsupportedReason().then((reason) => (gpuReason = reason));

	// Read once the browser can draw it: the points of a table that cannot be drawn are never fetched.
	const read = $derived(
		args && setup && !editing && missing.length === 0 && gpuReason === null
			? derivedPoints({ ...args, setup })
			: null,
	);
	const pts = $derived(read?.current ?? null);

	const columns = $derived(args && !editing ? tableColumns(args) : null);
	/** What the rows are narrowed by, on columns the table has. */
	const filters = $derived(
		info
			? plain.rows.filters.filter(
					(f) =>
						goneFilters(
							[f],
							info.columns.map((c) => c.name),
						).length === 0,
				)
			: [],
	);
	/** Every row the filters and the words searched for find. The nearest rows are the best of all, and no match. */
	const matches = $derived(
		args && pts && (filters.length > 0 || plain.rows.q)
			? tableMatches({ ...args, q: plain.rows.q, filters: $state.snapshot(filters) })
			: null,
	);
	$effect(() => {
		const failed = matches?.error;
		if (failed) untrack(() => plain.letGoOfRefused(failed));
	});
	const found = $derived(matches && !matches.error ? (matches.current ?? null) : null);
	const finding = $derived(matches !== null && !matches.error && found === null);
	$effect(() => {
		// What was lit stays while another match of the same table is found.
		if (finding) return;
		const has = found?.tester();
		untrack(() => (has ? atlas.setFilterRows(has) : atlas.clearFilter()));
	});
	/** The words searched for, which Rows lists by, as one more chip. */
	const searched = $derived<OtherChip[]>(
		plain.rows.q
			? [
					{
						id: 'search',
						label: `“${plain.rows.q}”`,
						title: 'What Rows searches for',
						clear: 'Clear the search',
						onclear: () => plain.search(''),
					},
				]
			: [],
	);
	const key = $derived(
		args && setup ? `${args.dataset}\u0000${args.table}\u0000${JSON.stringify(setup)}` : '',
	);
	const selected = $derived(atlas.selectedIds);

	/** What the colour column is known to the map by: a column may be called what the map calls its own colourings. */
	const COLOUR = 'colour';
	/** The rows as the map takes them: each named by its row id, and coloured by the one column chosen. */
	const source = $derived.by((): PointSource | null => {
		if (!pts) return null;
		const { count, x, y, rowid, color } = pts;
		return {
			name: key,
			points: {
				count,
				x,
				y,
				rowid,
				channels: color?.kind === 'category' ? { [COLOUR]: color } : {},
				...(color?.kind === 'number' ? { numbers: { [COLOUR]: color.values } } : {}),
				identity: (i) => (i < count ? [rowid[i]!] : null),
			},
		};
	});

	/** The number its points are coloured by, for the statistics of a selection. The columns they are placed by are no
	 *  part of it: the page holds their places on the map, not their values. */
	const numbers = $derived.by(() => {
		if (!pts || !setup?.color || pts.color?.kind !== 'number') return null;
		return {
			of: `${key}\u0000${args?.version ?? ''}`,
			columns: [{ name: setup.color, label: setup.color }],
			read: spreadHeld(pts.rowid, pts.color.values),
		};
	});
	/** Whether there is anything to say of a selection. */
	const describes = $derived((pts?.color ?? null) !== null);

	const maximized = $derived(dockControl.maximized === 'atlas');
	let mode = $state<AtlasTool>('pan');
	/** What the map says of itself, for the toolbar. */
	let drawn = $state.raw<MapFacts | null>(null);
	const opened = $derived(plain.opened);
	/** The row open that the reader closed the maximized map's pane on. */
	let closedRow = $state.raw<typeof plain.opened>(null);
	const rowOpen = $derived(opened !== null && opened.table === table && opened !== closedRow);
	/** The most selected rows listed at once. */
	const LISTED = 500;
	const listed = $derived([...selected].slice(0, LISTED));
	/** The row open, ringed and named. */
	const active = $derived.by(() => {
		if (!pts || !opened || opened.table !== table) return null;
		const i = pts.rowid.indexOf(opened.rowid);
		return i < 0 ? null : { key: String(opened.rowid), name: label(i) ?? '' };
	});

	/** Open a point's row in full. */
	function openRow(rowid: number | null): void {
		if (rowid === null || !facts || !table || !info) return;
		plain.opened = {
			table,
			rowid,
			version: info.version,
			committed_at: info.committed_at,
			qualified: qualifiedTable(facts.id, table),
		};
		dockControl.inspect();
	}

	const n = (v: number): string => v.toLocaleString();
	const label = (i: number): string | null => {
		const l = pts?.label;
		return l ? (l.labels[l.codes[i] ?? 0] ?? null) : null;
	};
	const colourOf = (i: number): string | null => {
		if (!pts?.color) return null;
		return pts.color.kind === 'number'
			? String(pts.color.values[i])
			: (pts.color.labels[pts.color.codes[i] ?? 0] ?? null);
	};
	const selectedLabels = $derived(
		[...selected].slice(0, 8).map((i) => label(i) ?? `row ${pts?.rowid[i]}`),
	);

	/** What the map places; what its read left out; and how it placed the rows, a note, not something left out. */
	const footer = $derived.by((): FooterFields | undefined => {
		if (!pts) return undefined;
		const rows = `${n(pts.count)} of ${counted(pts.extent.total, 'row')}`;
		const shown = finding ? `${rows} · finding what matches…` : found ? matching(found) : rows;
		return {
			shown: atlas.selectedCount > 0 ? `${shown} · ${n(atlas.selectedCount)} selected` : shown,
			settling: finding,
			cut: bothCuts(
				pts.dropped > 0
					? notesCut([`${counted(pts.dropped, 'row')} left out: no finite position`])
					: null,
				extentCut(pts.extent),
			),
			notes: [
				...(pts.method === 'pca' && pts.variance !== null && setup?.place === 'vector'
					? [`PCA of ${setup.vector}, ${Math.round(pts.variance * 100)}% of variance kept`]
					: []),
				...outsideNote(drawn),
			],
			ms: Math.max(read?.ms ?? 0, matches?.ms ?? 0),
		};
	});

	$effect(() =>
		shortcuts.offer(() => [
			{
				heading: 'The Atlas',
				note: 'While the focus is in the Atlas.',
				items: Object.values(ATLAS_KEYS),
			},
		]),
	);

	const GESTURES = [
		'Drag to move the map, and scroll to zoom.',
		'Hold Shift and drag round some points to select them; with Lasso on, a drag alone does.',
		'Click a name, or its row in the legend, to go to that part of the map.',
		'Click a point to open its row.',
	];
</script>

{#snippet tool(value: AtlasTool, word: string, title: string)}
	<FitTip tip={title}>
		{#snippet control(props)}
			<Button
				{...props}
				variant={mode === value ? 'secondary' : 'ghost'}
				size="xs"
				aria-pressed={mode === value}
				aria-label={word}
				onclick={() => (mode = value)}
				>{#if value === 'lasso'}<Lasso />{:else}<Hand />{/if}<span data-fit-word>{word}</span
				></Button
			>
		{/snippet}
	</FitTip>
{/snippet}

{#snippet modes()}
	<FitItem id="plain-atlas-tool" steps="icon:1">
		<div class="flex items-center gap-0.5" role="group" aria-label="Tool">
			{@render tool('pan', 'Pan', 'Drag to move the map; with Shift, to select')}
			{@render tool(
				'lasso',
				'Lasso',
				'Drag round points to select them; with Shift, to move the map',
			)}
		</div>
	</FitItem>
	{#if drawn && drawn.lit !== null}
		<FitItem id="plain-atlas-only" steps="icon:1"><OnlyMatches map={atlas} /></FitItem>
	{/if}
	{#if pts?.color && drawn}
		{@const shown = drawn.legendShown}
		<FitItem id="plain-atlas-legend" steps="icon:1">
			<FitTip tip="Legend">
				{#snippet control(props)}
					<Button
						{...props}
						variant={shown ? 'secondary' : 'ghost'}
						size="xs"
						aria-label="Legend"
						aria-pressed={shown}
						onclick={() => (selectionPane.legend = !shown)}
						><ListIcon /><span data-fit-word>Legend</span></Button
					>
				{/snippet}
			</FitTip>
		</FitItem>
	{/if}
{/snippet}

{#snippet more()}
	<Button variant="ghost" size="xs" onclick={() => plain.edit('atlas')}>
		<Settings2 /> Change set-up…
	</Button>
	<PanelHelp title="How to use the map" items={GESTURES} />
{/snippet}

{#snippet narrowing()}
	<TableFilters
		id="plain-atlas"
		columns={columns?.current?.columns ?? null}
		others={searched}
		failed={columns?.error && !columns.current
			? { error: columns.error, again: () => void columns.refresh() }
			: null}
	/>
	{#if atlas.selectedCount > 0}{@render selecting()}{/if}
{/snippet}

{#snippet selecting()}
	<FitItem id="plain-atlas-selection" steps="truncate:6:76">
		<FilterChip
			label="{n(atlas.selectedCount)} selected"
			title="{selectedLabels.join(', ')}{atlas.selectedCount > selectedLabels.length ? ', …' : ''}"
			clear="Clear the selection"
			onclear={(from) => void clearSelection(atlas, from)}
		/>
	</FitItem>
	{#if !maximized && describes}
		<StatisticsButton bind:open={selectionPane.docked} />
	{/if}
	{#if maximized && !selectionPane.maximized}<OpenSelection id="plain-atlas-rows" />{/if}
{/snippet}

{#snippet action()}
	<SendAction keys={[]} total={atlas.selectedCount} from={null} origin="atlas" />
{/snippet}

{#snippet map()}
	<AtlasMap
		{source}
		{atlas}
		{active}
		onpress={({ rowid }) => openRow(rowid)}
		channelName={() => setup?.color ?? ''}
		bind:mode
		bind:legendOpen={selectionPane.legend}
		onfacts={(next) => (drawn = next)}
	>
		{#snippet card({ index, at, within })}
			{#if index !== null && pts}
				<PointerCard x={at.x} y={at.y} {within} data-testid="atlas-card">
					<p class="p-2.5 break-words">
						<span class="text-sm">{label(index) ?? `row ${pts.rowid[index]}`}</span>
						{#if colourOf(index) !== null}
							<span class="text-muted-foreground"> · {setup?.color} {colourOf(index)}</span>
						{/if}
					</p>
				</PointerCard>
			{/if}
		{/snippet}
		{#snippet over()}
			<MapNote
				failure={matches?.error
					? {
							what: 'What matches could not be found.',
							error: matches.error,
							again: () => void matches.refresh(),
						}
					: null}
				blank={atlas.only && !finding && drawn?.lit === 0}
				legend={drawn?.legendShown ?? false}
			/>
		{/snippet}
	</AtlasMap>
{/snippet}

{#snippet row()}
	<RowPanel plain />
{/snippet}

{#snippet selectionTools()}
	<SelectionSwitch bind:shows={selectionPane.shows} items="Rows" />
{/snippet}

{#snippet selection()}
	{#if describes && (selectionPane.shows === 'statistics' || !maximized)}
		<Statistics {atlas} {numbers} channelName={() => setup?.color ?? ''} />
	{:else if pts}
		<!-- The selected rows as the map read them: what they are called and coloured by, each opening in full. -->
		<table class="w-full text-left text-xs">
			<thead class="text-muted-foreground border-border bg-card sticky top-0 border-b">
				<tr>
					<th class="px-3 py-1.5 font-medium">{setup?.label ?? 'Row'}</th>
					{#if setup?.color}<th class="px-3 py-1.5 font-medium">{setup.color}</th>{/if}
				</tr>
			</thead>
			<tbody>
				{#each listed as i (i)}
					<tr class="border-border/50 hover:bg-muted/60 border-b">
						<td class="px-3 py-1">
							<button
								type="button"
								class="focus-visible:ring-ring/50 rounded-sm text-left outline-none focus-visible:ring-2"
								onclick={() => openRow(pts.rowid[i]!)}>{label(i) ?? `row ${pts.rowid[i]}`}</button
							>
						</td>
						{#if setup?.color}<td class="text-muted-foreground px-3 py-1">{colourOf(i) ?? ''}</td
							>{/if}
					</tr>
				{/each}
			</tbody>
		</table>
		{#if atlas.selectedCount > listed.length}
			<p class="text-muted-foreground p-3 text-xs">
				The first {n(listed.length)} of {n(atlas.selectedCount)} selected are listed.
			</p>
		{/if}
	{/if}
{/snippet}

<PanelFrame
	name="Atlas"
	keys={clearsSelection(atlas)}
	filters={pts && !editing ? narrowing : undefined}
	modes={pts && !editing ? modes : undefined}
	more={pts && !editing ? more : undefined}
	{footer}
	action={pts && !editing ? action : undefined}
>
	<div class="flex h-full min-h-0 flex-col">
		{#if !args}
			<NoTable />
		{:else if editing}
			<div class="min-h-0 flex-1 overflow-auto">
				{#if profile?.error && !profile.current}
					<div class="grid h-full place-items-center">
						<ReadFailure
							what="The table's columns could not be read."
							error={profile.error}
							onretry={() => void profile.refresh()}
						/>
					</div>
				{:else if !profile?.current}
					<p class="text-muted-foreground p-6 text-center text-sm" role="status">
						Reading a sample of the table to suggest columns…
					</p>
				{:else}
					<SetupForm
						panel="atlas"
						dataset={args.dataset}
						profile={profile.current}
						current={setup}
						onconfirm={(next) => plain.setUp('atlas', next as AtlasSetup)}
						oncancel={setup ? () => plain.edit('atlas', false) : undefined}
					/>
				{/if}
			</div>
		{:else if missing.length > 0}
			<div class="m-auto flex max-w-sm flex-col items-center gap-2 p-6 text-center" role="alert">
				<p class="text-sm font-medium">This atlas cannot be drawn</p>
				<p class="text-muted-foreground text-xs">
					Its set-up names {missing.length === 1 ? 'a column' : 'columns'} the table no longer holds:
					<span class="text-foreground font-mono">{missing.join(', ')}</span>.
				</p>
				<Button size="sm" onclick={() => plain.edit('atlas')}>Set up again</Button>
			</div>
		{:else if gpuReason}
			<div class="m-auto flex flex-col items-center gap-1 px-6 text-center text-sm" role="status">
				<span class="text-destructive">{gpuReason}</span>
				<span class="text-muted-foreground"
					>The atlas draws with WebGPU. The rows work without it.</span
				>
			</div>
		{:else if read?.error && !pts}
			<div class="grid h-full place-items-center">
				<ReadFailure
					what="The atlas could not be drawn."
					error={read.error}
					onretry={() => void read.refresh()}
				/>
			</div>
		{:else if !pts}
			<Spinner showLabel label="Placing the points…" class="m-auto" />
		{:else}
			<div class="min-h-0 flex-1">
				<MapPanes
					{map}
					storageKey="workbench-plain-atlas-pane"
					beside={maximized && rowOpen
						? { title: 'Values', content: row, onclose: () => (closedRow = opened) }
						: null}
					under={atlas.selectedCount > 0 &&
					(maximized ? selectionPane.maximized : selectionPane.docked && describes)
						? {
								title: maximized ? 'Selection' : 'Statistics',
								content: selection,
								tools: maximized && describes ? selectionTools : undefined,
								onclose: () => (selectionPane[maximized ? 'maximized' : 'docked'] = false),
							}
						: null}
				/>
			</div>
		{/if}
	</div>
</PanelFrame>
