<script module lang="ts">
	import { AtlasState } from '@workbench/atlas';

	/** What the reader did to the map: kept across the dock remounting the panel, and started afresh by the map itself for
	 *  another set-up, whose points have another name. */
	const atlas = new AtlasState();
</script>

<script lang="ts">
	/**
	 * The Atlas of a table nobody stamped, from the columns a person picked (`#lib/plain/setup.ts`): each row
	 * placed by two numeric columns, or by a vector column the viewer projects to two dimensions, coloured
	 * and labelled by the columns chosen. Until it is set up, the panel is its set-up form
	 * (`#lib/plain/SetupForm.svelte`), filled in where the schema suggests exactly one answer.
	 *
	 * It is drawn by the same map as the stamped atlas (`@workbench/atlas`), over points it holds in memory:
	 * lasso and pan, a legend whose category selects its points, a hovered point's label, and a clicked
	 * point opened in full in the Row panel. A table past the viewer's cap is drawn from an evenly spaced
	 * sample, and the panel's footer says so. A set-up naming a column the table no longer holds is reported, with
	 * the way to set it up again, and nothing is read for it.
	 */
	import { Hand, Lasso, List as ListIcon, Settings2, Waves } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { Spinner } from '@ui-kit/core/spinner';
	import { AtlasMap, spreadHeld, Statistics } from '@workbench/atlas';
	import type { AtlasTool, MapFacts, PointSource } from '@workbench/atlas';
	import { derivedPoints, tableProfile } from '#lib/api/derived.api.ts';
	import { crossFilter } from '#lib/atlas/cross-filter.svelte.ts';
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
	import {
		bothCuts,
		counted,
		extentCut,
		notesCut,
		type FooterFields,
	} from '#lib/dock/panel-footer.ts';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import FilterChip from '#lib/dock/FilterChip.svelte';
	import SendAction from '#lib/explore/components/send-action.svelte';
	import { plain } from '#lib/plain/plain.svelte.ts';
	import type { AtlasSetup } from '#lib/api/setups.ts';
	import { missingColumns } from '#lib/plain/setup.ts';
	import { qualifiedTable } from '#lib/plain/tables.ts';
	import ReadFailure from '#lib/dock/ReadFailure.svelte';
	import RowPanel from './RowPanel.svelte';
	import { writtenVersion } from '#lib/api/reading.ts';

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
	let mode = $state<AtlasTool>('lasso');
	/** Whether the legend shows on a narrow map, where it is a toggle (always shown when wide). */
	let legendOpen = $state(false);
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

	/** Open the row of the point `i` in full. */
	function openPoint(i: number): void {
		if (!pts || !facts || !table || !info) return;
		plain.opened = {
			table,
			rowid: pts.rowid[i]!,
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
		return {
			shown: `${n(pts.count)} of ${counted(pts.extent.total, 'row')}`,
			cut: bothCuts(
				pts.dropped > 0
					? notesCut([`${counted(pts.dropped, 'row')} left out: no finite position`])
					: null,
				extentCut(pts.extent),
			),
			notes:
				pts.method === 'pca' && pts.variance !== null && setup?.place === 'vector'
					? [`PCA of ${setup.vector}, ${Math.round(pts.variance * 100)}% of variance kept`]
					: [],
			ms: read?.ms ?? null,
		};
	});

	const GESTURES = [
		'Drag to lasso a region, or pick a category in the legend, to select its points.',
		'Click a point to open its row.',
		'Scroll to zoom; with Pan, or a shift- or middle-drag, move the map.',
	];
</script>

{#snippet tool(value: 'lasso' | 'pan', word: string, title: string)}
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
			{@render tool('lasso', 'Lasso', 'Lasso: drag to select a region')}
			{@render tool('pan', 'Pan', 'Pan: drag to move; scroll to zoom')}
		</div>
	</FitItem>
	{#if pts?.color && drawn && !drawn.legendBeside}
		<!-- The legend, behind a toggle where the map is too narrow to hold it beside its points (the map's own layout):
		     drawn or not, never hidden by the panel's width, since its measured width must not depend on the row's. -->
		<FitItem id="plain-atlas-legend" steps="icon:1">
			<FitTip tip="Legend">
				{#snippet control(props)}
					<Button
						{...props}
						variant={legendOpen ? 'secondary' : 'ghost'}
						size="xs"
						aria-label="Legend"
						aria-pressed={legendOpen}
						onclick={() => (legendOpen = !legendOpen)}
						><ListIcon /><span data-fit-word>Legend</span></Button
					>
				{/snippet}
			</FitTip>
		</FitItem>
	{/if}
{/snippet}

{#snippet more()}
	{#if drawn?.density === null}
		<Button
			variant={crossFilter.density ? 'secondary' : 'ghost'}
			size="xs"
			aria-label="Show density"
			aria-pressed={crossFilter.density}
			onclick={() => (crossFilter.density = !crossFilter.density)}
		>
			<Waves /> Density
		</Button>
	{/if}
	<Button variant="ghost" size="xs" onclick={() => plain.edit('atlas')}>
		<Settings2 /> Change set-up…
	</Button>
	<PanelHelp title="How to use the map" items={GESTURES} />
{/snippet}

{#snippet filters()}
	<FitItem id="plain-atlas-selection" steps="truncate:6:76">
		<FilterChip
			label="{n(selected.size)} selected"
			title="{selectedLabels.join(', ')}{selected.size > selectedLabels.length ? ', …' : ''}"
			clear="Clear the selection"
			onclear={() => atlas.clearSelection()}
		/>
	</FitItem>
	{#if !maximized && describes}
		<StatisticsButton bind:open={selectionPane.docked} />
	{/if}
	{#if maximized && !selectionPane.maximized}<OpenSelection id="plain-atlas-rows" />{/if}
{/snippet}

{#snippet action()}
	<SendAction keys={[]} total={selected.size} from={null} origin="atlas" />
{/snippet}

{#snippet map()}
	<AtlasMap
		{source}
		{atlas}
		{active}
		onpress={({ index }) => openPoint(index)}
		density={crossFilter.density}
		channelName={() => setup?.color ?? ''}
		clearOfLegend
		bind:mode
		bind:legendOpen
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
								onclick={() => openPoint(i)}>{label(i) ?? `row ${pts.rowid[i]}`}</button
							>
						</td>
						{#if setup?.color}<td class="text-muted-foreground px-3 py-1">{colourOf(i) ?? ''}</td
							>{/if}
					</tr>
				{/each}
			</tbody>
		</table>
		{#if selected.size > listed.length}
			<p class="text-muted-foreground p-3 text-xs">
				The first {n(listed.length)} of {n(selected.size)} selected are listed.
			</p>
		{/if}
	{/if}
{/snippet}

<PanelFrame
	name="Atlas"
	filters={pts && !editing && selected.size > 0 ? filters : undefined}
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
						? { title: 'Row', content: row, onclose: () => (closedRow = opened) }
						: null}
					under={selected.size > 0 &&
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
