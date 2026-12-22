<script module lang="ts">
	/** The map's selection and hidden categories, kept across the dock remounting the panel, and started
	 *  afresh for another set-up. */
	const kept = $state<{ key: string; selected: number[]; hidden: number[] }>({
		key: '',
		selected: [],
		hidden: [],
	});
</script>

<script lang="ts">
	/**
	 * The Atlas of a table nobody stamped, from the columns a person picked (`#lib/plain/setup.ts`): each row
	 * placed by two numeric columns, or by a vector column the viewer projects to two dimensions, coloured
	 * and labelled by the columns chosen. Until it is set up, the panel is its set-up form
	 * (`#lib/plain/SetupForm.svelte`), filled in where the schema suggests exactly one answer.
	 *
	 * It draws as the stamped atlas does, with the same WebGPU renderer (`#lib/atlas/gpu-scatter.svelte`):
	 * lasso and pan, a legend whose category selects its points, a hovered point's label, and a clicked
	 * point opened in full in the Row panel. A table past the viewer's cap is drawn from an evenly spaced
	 * sample, and the panel's footer says so. A set-up naming a column the table no longer holds is reported, with
	 * the way to set it up again, and nothing is read for it.
	 */
	import { observeSize } from '#lib/element-size.ts';
	import { Hand, Lasso, List as ListIcon, Loader2, Rows3, Settings2, Waves } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { appearance } from '@ui-kit/core/appearance';
	import { interpolateViridis } from 'd3-scale-chromatic';
	import { derivedPoints, tableProfile } from '#lib/api/derived.api.ts';
	import { DENSITY_FROM } from '#lib/atlas/atlas-look.ts';
	import { groupPlaces, type MapName } from '#lib/atlas/atlas-names.ts';
	import { crossFilter } from '#lib/atlas/cross-filter.svelte.ts';
	import MapPanes from '#lib/atlas/MapPanes.svelte';
	import AtlasLegend from '#lib/atlas/AtlasLegend.svelte';
	import GpuScatter from '#lib/atlas/gpu-scatter.svelte';
	import {
		buildHuePalette,
		DIM_ALPHA,
		hexToRgb,
		ATLAS_PALETTE,
		NOISE_ALPHA,
	} from '#lib/atlas/atlas-colors.ts';
	import { indicesInPolygon, type Pt } from '#lib/atlas/atlas-geometry.ts';
	import { buildGrid, nearestIndex } from '#lib/atlas/atlas-grid.ts';
	import { buildCategoryLegend } from '#lib/atlas/atlas-legend.ts';
	import { LEGEND_BESIDE_PX } from '#lib/atlas/atlas-tools.ts';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import { themeRgba } from '#lib/gpu/theme-colours.svelte.ts';
	import { themeBackground } from '#lib/gpu/css-color.ts';
	import { gpuUnsupportedReason } from '#lib/gpu/gpu-support.ts';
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

	const MAX_DISTINCT = 512;
	const ST_NORMAL = 0;
	const ST_NOISE = 1;
	const ST_DIMMED = 2;
	const ST_HIDDEN = 3;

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
	const selected = $derived(kept.key === key ? new Set(kept.selected) : new Set<number>());
	const hidden = $derived(kept.key === key ? new Set(kept.hidden) : new Set<number>());

	// The page's mode and its background, read again whenever the theme, mode or accent changes.
	const isDark = $derived(appearance.dark);
	const background = $derived((void appearance.resolved, themeBackground()));

	const grid = $derived(pts ? buildGrid(pts.x, pts.y) : null);
	const fitBounds = $derived.by(() => {
		if (!pts || pts.count === 0) return { minX: -1, minY: -1, maxX: 1, maxY: 1 };
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (let i = 0; i < pts.count; i++) {
			minX = Math.min(minX, pts.x[i]!);
			maxX = Math.max(maxX, pts.x[i]!);
			minY = Math.min(minY, pts.y[i]!);
			maxY = Math.max(maxY, pts.y[i]!);
		}
		return { minX, minY, maxX, maxY };
	});
	const category = $derived(pts?.color?.kind === 'category' ? pts.color : null);
	const numberRange = $derived.by(() => {
		if (pts?.color?.kind !== 'number') return null;
		let lo = Infinity;
		let hi = -Infinity;
		for (const v of pts.color.values) {
			if (!Number.isFinite(v)) continue;
			lo = Math.min(lo, v);
			hi = Math.max(hi, v);
		}
		return Number.isFinite(lo) ? { lo, hi } : null;
	});

	const baseRgb = $derived.by((): Uint8Array | null => {
		if (!pts) return null;
		const buf = new Uint8Array(pts.count * 3);
		const put = (i: number, r: number, g: number, b: number): void => {
			buf[i * 3] = r;
			buf[i * 3 + 1] = g;
			buf[i * 3 + 2] = b;
		};
		const noise = hexToRgb((isDark ? ATLAS_PALETTE.dark : ATLAS_PALETTE.light).noise);
		if (category) {
			const distinct = Math.min(MAX_DISTINCT, category.labels.length);
			const palette = buildHuePalette(distinct, isDark);
			for (let i = 0; i < pts.count; i++) {
				const code = category.codes[i] ?? 0;
				const c = (category.labels[code] ?? '') === '' ? noise : (palette[code] ?? noise);
				put(i, c.r, c.g, c.b);
			}
		} else if (pts.color?.kind === 'number' && numberRange) {
			const span = numberRange.hi - numberRange.lo || 1;
			for (let i = 0; i < pts.count; i++) {
				const v = pts.color.values[i]!;
				if (!Number.isFinite(v)) {
					put(i, noise.r, noise.g, noise.b);
					continue;
				}
				const c = hexToRgb(interpolateViridis((v - numberRange.lo) / span));
				put(i, c.r, c.g, c.b);
			}
		} else {
			const [r, g, b] = themeRgba('--primary', '#6a7fd4').map((v) => Math.round(v * 255));
			for (let i = 0; i < pts.count; i++) put(i, r ?? 0, g ?? 0, b ?? 0);
		}
		return buf;
	});

	const pointState = $derived.by((): Uint8Array | null => {
		if (!pts) return null;
		const buf = new Uint8Array(pts.count);
		const any = selected.size > 0;
		for (let i = 0; i < pts.count; i++) {
			const code = category?.codes[i];
			if (code !== undefined && hidden.has(code)) buf[i] = ST_HIDDEN;
			else if (any && !selected.has(i)) buf[i] = ST_DIMMED;
			else if (category && (category.labels[code ?? 0] ?? '') === '') buf[i] = ST_NOISE;
			else buf[i] = ST_NORMAL;
		}
		return buf;
	});

	const legendRows = $derived(
		category
			? buildCategoryLegend(category, selected.size > 0 ? selected : null, isDark, MAX_DISTINCT)
			: [],
	);

	const maximized = $derived(dockControl.maximized === 'atlas');
	let mode = $state<'lasso' | 'pan'>('lasso');
	/** Whether the legend shows on a narrow map, where it is a toggle (always shown when wide). */
	let legendOpen = $state(false);
	let mapW = $state(0);
	const legendBeside = $derived(mapW >= LEGEND_BESIDE_PX);
	let mapH = $state(0);
	let hover = $state<{ index: number; x: number; y: number } | null>(null);
	let pointer = { x: 0, y: 0 };
	const opened = $derived(plain.opened);
	// What the maximized map's panes show, until the reader closes one: the row open, and the rows selected.
	let closedRow = $state.raw<typeof plain.opened>(null);
	let closedRows = $state.raw<number[] | null>(null);
	const rowOpen = $derived(opened !== null && opened.table === table && opened !== closedRow);
	/** The most selected rows listed at once. */
	const LISTED = 500;
	const listed = $derived([...selected].slice(0, LISTED));
	const markAt = (i: number): { x: number; y: number; rgb: [number, number, number] } | null => {
		const [px, py] = [pts?.x[i], pts?.y[i]];
		if (px === undefined || py === undefined || !baseRgb) return null;
		return { x: px, y: py, rgb: [baseRgb[i * 3]!, baseRgb[i * 3 + 1]!, baseRgb[i * 3 + 2]!] };
	};
	const marker = $derived.by(() => {
		if (!pts || !opened || opened.table !== table) return null;
		const i = pts.rowid.indexOf(opened.rowid);
		const mark = i < 0 ? null : markAt(i);
		return mark && { ...mark, name: label(i) ?? '' };
	});
	const hoveredMark = $derived(hover ? markAt(hover.index) : null);
	/** Each category's name at the middle of its rows. */
	const mapNames = $derived.by((): MapName[] => {
		if (!pts || !category || !baseRgb) return [];
		return [...groupPlaces(category.codes, pts.x, pts.y)].flatMap(([code, place]) => {
			const text = category.labels[code] ?? '';
			const mark = markAt(place.first);
			return text === '' || !mark || hidden.has(code)
				? []
				: [{ ...place, text, number: null, rgb: mark.rgb }];
		});
	});

	/** Select `indices` of this set-up's points; a selection kept for another set-up is let go. */
	function select(indices: number[]): void {
		if (kept.key !== key) kept.hidden = [];
		kept.key = key;
		kept.selected = indices;
	}

	function onHover(dataX: number, dataY: number): void {
		if (!grid || !pts) return;
		const i = nearestIndex(grid, pts.x, pts.y, dataX, dataY);
		hover = i === null ? null : { index: i, x: pointer.x, y: pointer.y };
	}

	function onPick(dataX: number, dataY: number): void {
		if (!grid || !pts) return;
		const i = nearestIndex(grid, pts.x, pts.y, dataX, dataY);
		if (i !== null) openPoint(i);
	}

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

	function onLasso(poly: number[]): void {
		if (!pts) return;
		const points: Pt[] = [];
		for (let i = 0; i + 1 < poly.length; i += 2) points.push({ x: poly[i]!, y: poly[i + 1]! });
		if (points.length >= 3) select(indicesInPolygon(pts.x, pts.y, points));
	}

	function pickCategory(code: number): void {
		if (!category) return;
		const out: number[] = [];
		for (let i = 0; i < category.codes.length; i++) if (category.codes[i] === code) out.push(i);
		select(out);
	}

	function toggleHidden(code: number): void {
		if (kept.key !== key) kept.selected = [];
		const now = [...hidden];
		kept.key = key;
		kept.hidden = hidden.has(code) ? now.filter((c) => c !== code) : [...now, code];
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
	{#if (category || numberRange) && !legendBeside}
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
	{#if pts && pts.count >= DENSITY_FROM}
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
	{#if maximized && closedRows === kept.selected}
		<FitItem id="plain-atlas-rows" steps="icon:2">
			<Button variant="ghost" size="xs" aria-label="List rows" onclick={() => (closedRows = null)}
				><Rows3 /><span data-fit-word>List rows</span></Button
			>
		</FitItem>
	{/if}
	<FitItem id="plain-atlas-selection" steps="truncate:6:76">
		<FilterChip
			label="{n(selected.size)} selected"
			title="{selectedLabels.join(', ')}{selected.size > selectedLabels.length ? ', …' : ''}"
			clear="Clear the selection"
			onclear={() => select([])}
		/>
	</FitItem>
{/snippet}

{#snippet action()}
	<SendAction keys={[]} total={selected.size} from={null} origin="atlas" />
{/snippet}

{#snippet map()}
	{#if pts && baseRgb && pointState}
		<div
			{@attach observeSize((w, h) => ([mapW, mapH] = [w, h]))}
			onpointermove={(e) => {
				const rect = e.currentTarget.getBoundingClientRect();
				pointer = { x: e.clientX - rect.left, y: e.clientY - rect.top };
			}}
			role="presentation"
			class="bg-background @container relative h-full min-h-0"
		>
			{#if mapW > 0 && mapH > 0}
				<GpuScatter
					xBits={pts.xBits}
					yBits={pts.yBits}
					{fitBounds}
					{baseRgb}
					state={pointState}
					filterAlpha={DIM_ALPHA}
					noiseAlpha={NOISE_ALPHA}
					pointSize={0}
					width={mapW}
					height={mapH}
					{background}
					{onHover}
					onHoverEnd={() => (hover = null)}
					{onPick}
					{onLasso}
					{mode}
					{marker}
					hovered={hoveredMark}
					names={mapNames}
					density={crossFilter.density}
					insets={{
						top: 20,
						// Beside the legend where it stands at the map's side (a wide map); a narrow map holds it
						// at its top, behind the toolbar's Legend.
						right: (category || numberRange) && legendBeside ? 240 : 20,
						bottom: 20,
						left: 20,
					}}
				/>
			{/if}

			{#if hover}
				<div
					class="border-border bg-popover text-popover-foreground pointer-events-none absolute z-30 max-w-xs rounded-lg border px-2 py-1 text-xs shadow-md"
					style:left="{hover.x + 12}px"
					style:top="{hover.y + 12}px"
				>
					<span class="font-medium">{label(hover.index) ?? `row ${pts.rowid[hover.index]}`}</span>
					{#if colourOf(hover.index) !== null}
						<span class="text-muted-foreground"> · {setup?.color} {colourOf(hover.index)}</span>
					{/if}
				</div>
			{/if}

			<div class={legendOpen || legendBeside ? 'contents' : 'hidden'}>
				{#if category}
					<AtlasLegend
						legendMode={setup?.color ?? 'none'}
						clusterRows={[]}
						categoryRows={legendRows}
						clusterStats={{ total: 0, noise: 0 }}
						categoryTitle={setup?.color ?? ''}
						categoryTotal={category.labels.length}
						legendFiltered={selected.size > 0}
						{hidden}
						{isDark}
						onPickCluster={() => {}}
						onPickCategory={pickCategory}
						onToggleHidden={toggleHidden}
						onShowAll={() => (kept.hidden = [])}
					/>
				{:else if numberRange}
					<div
						class="border-border bg-card/85 absolute top-3 right-3 flex flex-col gap-1 rounded-lg border p-2 text-xs shadow-sm backdrop-blur"
						aria-label="Colour scale"
					>
						<span class="text-muted-foreground font-medium">{setup?.color}</span>
						<span
							class="block h-2 w-40 rounded"
							style:background="linear-gradient(to right, {interpolateViridis(0)}, {interpolateViridis(
								0.5,
							)}, {interpolateViridis(1)})"
						></span>
						<span class="text-muted-foreground flex justify-between tabular-nums"
							><span>{numberRange.lo.toLocaleString()}</span><span
								>{numberRange.hi.toLocaleString()}</span
							></span
						>
					</div>
				{/if}
			</div>
		</div>
	{/if}
{/snippet}

{#snippet row()}
	<RowPanel plain />
{/snippet}

{#snippet selection()}
	{#if pts}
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
		{:else if !pts || !baseRgb || !pointState}
			<p class="text-muted-foreground m-auto flex items-center gap-2 text-sm" role="status">
				<Loader2 class="size-4 animate-spin" /> Placing the points…
			</p>
		{:else}
			<div class="min-h-0 flex-1">
				{#if maximized}
					<MapPanes
						{map}
						storageKey="workbench-plain-atlas-pane"
						beside={rowOpen
							? { title: 'Row', content: row, onclose: () => (closedRow = opened) }
							: null}
						under={selected.size > 0 && !(closedRows === kept.selected)
							? {
									title: 'Selection',
									content: selection,
									onclose: () => (closedRows = kept.selected),
								}
							: null}
					/>
				{:else}
					{@render map()}
				{/if}
			</div>
		{/if}
	</div>
</PanelFrame>
