<script module lang="ts">
	import { SvelteSet } from 'svelte/reactivity';

	/** What the reader chose, kept across the dock remounting the panel (moved, maximized, popped out): the mode for the
	 *  page's life, the rest started afresh for another dataset. */
	const kept = $state<{
		dataset: string | null;
		mode: 'diagram' | 'list';
		fit: boolean;
		/** The table whose rows stand in for the schema, and where its page starts. */
		rows: { table: string; offset: number } | null;
	}>({ dataset: null, mode: 'diagram', fit: false, rows: null });
	/** The cards showing every field, and the tables of the list whose fields are folded. */
	const unfolded = new SvelteSet<string>();
	const folded = new SvelteSet<string>();
</script>

<script lang="ts">
	/**
	 * What a dataset is made of: its tables, their fields and indexes, and how they reference each other, from one read of
	 * their metadata (`datasetSchema`, `GET /api/datasets/{id}/schema`). As a diagram, a card a table and a wire a
	 * reference (`#lib/schema/diagram.ts`), or as a list, the same facts in one table for the keyboard and a screen
	 * reader. The roles and references are those of the description that applies, or the workbench's suggestion, drawn
	 * dashed and said to be one.
	 *
	 * The description is read and set here too (`#lib/describe`), in a pane beside the tables: each role with what it names,
	 * lit on its table when pointed at. Being edited, the tables are drawn as the answers so far would have them
	 * (`draft.ts`), every one of them, and a role is given in the pane, on a card or in the list alike.
	 *
	 * A table's rows open from its card: a plain dataset's in Rows, on that table; a described one's items in Results, and
	 * any other table's as plain rows in this panel, with the way back to the schema in its toolbar.
	 */
	import {
		ChevronLeft,
		ChevronRight,
		List as ListIcon,
		Scan,
		SlidersHorizontal,
		Workflow,
	} from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import * as Empty from '@ui-kit/core/empty';
	import { GatedAction } from '@ui-kit/core/gated-action';
	import * as Tooltip from '@ui-kit/core/tooltip';
	import { activeTable, activeView } from '@workbench/explorer-api/descriptor';
	import { tick } from 'svelte';
	import { datasetSchema, tableRows } from '#lib/api/datasets.api.ts';
	import { descriptorStanding, descriptorSuggestion } from '#lib/api/descriptors.api.ts';
	import { writtenVersion } from '#lib/api/reading.ts';
	import { formatDay } from '#lib/dates.ts';
	import DescriptionPane from '#lib/describe/DescriptionPane.svelte';
	import { describing } from '#lib/describe/describe.svelte.ts';
	import { drafted } from '#lib/describe/draft.ts';
	import { describeForm, offersAt, take, type Place } from '#lib/describe/form.ts';
	import type { Lit, Picking } from '#lib/describe/picking.ts';
	import { failureText } from '#lib/failure.ts';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import FitItem from '#lib/dock/FitItem.svelte';
	import FitTip from '#lib/dock/FitTip.svelte';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import ReadFailure from '#lib/dock/ReadFailure.svelte';
	import { counted, range, type FooterFields } from '#lib/dock/panel-footer.ts';
	import { observeSize } from '#lib/element-size.ts';
	import Subject from '#lib/identity/Subject.svelte';
	import { plain as plainTable } from '#lib/plain/plain.svelte.ts';
	import SchemaDiagram from '#lib/schema/SchemaDiagram.svelte';
	import SchemaList from '#lib/schema/SchemaList.svelte';
	import SchemaRest from '#lib/schema/SchemaRest.svelte';
	import TableRows from '#lib/schema/TableRows.svelte';
	import { planDiagram, type Diagram } from '#lib/schema/diagram.ts';
	import { descriptionText } from '#lib/schema/words.ts';

	let { dataset, plain }: { dataset: string; plain: boolean } = $props();

	const PAGE_ROWS = 50;
	const LEAST_SCALE = 0.4;

	// The dataset page mounts its panels afresh for each dataset, so this is read when the panel mounts.
	// svelte-ignore state_referenced_locally
	if (kept.dataset !== dataset) {
		kept.dataset = dataset;
		kept.fit = false;
		kept.rows = null;
		unfolded.clear();
		folded.clear();
	}

	const read = $derived(datasetSchema(dataset));
	const schema = $derived(read.current ?? null);

	// ── the description beside the tables, and its editing (`#lib/describe`) ──────────────────────────────────────
	const editing = $derived(describing.isEditing(dataset));
	const described = $derived(describing.isOpen(dataset));
	const suggestionRead = $derived(described ? descriptorSuggestion(dataset) : null);
	const suggestion = $derived(suggestionRead?.current ?? null);
	/** Whether the reader may set the description, as the annotator answers it, and the record a person set. */
	const standingRead = $derived(descriptorStanding(dataset));
	/** None while its latest read failed, so a record saved since is never drawn as the one before it. Editing keeps what it
	 *  began from. */
	const standing = $derived(
		editing || standingRead.error === undefined ? (standingRead.current ?? null) : null,
	);
	const form = $derived(
		suggestion && standing
			? describeForm(
					suggestion,
					(editing ? describing.given : null) ?? standing.record?.answers ?? {},
					editing ? standing.writable : null,
				)
			: null,
	);
	/** The tables as they are drawn: by the answers so far while the description is being edited. */
	const drawn = $derived(schema && form && editing ? drafted(schema, form) : schema);
	const role = $derived(
		editing ? (form?.fields.find((field) => field.path === describing.role) ?? null) : null,
	);
	/** The role the pointer or the focus is on in the pane, over the one being answered. */
	let pointedAt = $state.raw<readonly Place[] | null>(null);
	const marked = $derived.by((): Lit | null => {
		if (!described) return null;
		const could =
			role && (role.kind === 'one' || role.kind === 'many')
				? role.options.flatMap((option) => option.places)
				: [];
		if (role) return { on: role.places, could };
		return pointedAt && pointedAt.length > 0 ? { on: pointedAt, could: [] } : null;
	});
	const picking = $derived.by((): Picking | null => {
		if (!editing || !form) return null;
		return {
			role,
			offers: (table, column) => offersAt(form, table, column),
			take: (offer) =>
				(describing.given = take(describing.given ?? standing?.record?.answers ?? {}, offer)),
		};
	});
	/** Bring where the role being answered sits, or could, into view beside the pane. */
	async function showRole(): Promise<void> {
		await tick();
		const place = role?.places[0] ?? marked?.could[0];
		if (!place) return;
		const use = place.column === null ? place.table : `${place.table}.${place.column}`;
		body
			?.querySelector(`[data-use="${CSS.escape(use)}"]`)
			?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
	}

	/** A card folds no field the role being answered could take. */
	const shownWhole = $derived(new Set([...unfolded, ...(marked?.could.map((p) => p.table) ?? [])]));
	/** What setting the description is called: a plain table is described, a person's edited, a pipeline's overridden. */
	const act = $derived(
		schema?.description.declared_by === 'person'
			? 'Edit description'
			: schema?.description.declared_by === null
				? 'Describe'
				: 'Override',
	);

	let size = $state.raw({ width: 0, height: 0 });
	const whole = $derived(
		drawn && size.width > 0
			? planDiagram(drawn, { width: size.width, unfolded: shownWhole, every: editing })
			: null,
	);
	const fitted = (plan: Diagram): number =>
		Math.max(LEAST_SCALE, Math.min(1, size.width / plan.width, size.height / plan.height));
	/** The diagram is larger than the panel: it scrolls, or is drawn smaller to fit. */
	const overflows = $derived(
		whole !== null && (whole.width > size.width || whole.height > size.height),
	);
	/** Drawn smaller, it has more room across, which its cards take. */
	const diagram = $derived(
		drawn && whole && overflows && kept.fit
			? planDiagram(drawn, {
					width: Math.floor(size.width / fitted(whole)),
					unfolded: shownWhole,
					every: editing,
				})
			: whole,
	);
	const scale = $derived(diagram && overflows && kept.fit ? fitted(diagram) : 1);

	/** The table whose rows are shown, while the schema still holds it. */
	const shownTable = $derived(
		kept.rows === null ? null : (schema?.tables.find((t) => t.name === kept.rows?.table) ?? null),
	);
	/** The description stands beside the schema, and, being edited, beside a table's rows too: they help decide. */
	const paned = $derived(described && (editing || shownTable === null));
	const rowsRead = $derived(
		shownTable && kept.rows
			? tableRows({
					dataset,
					table: shownTable.name,
					rows: {
						offset: kept.rows.offset,
						limit: PAGE_ROWS,
						sort: null,
						order: 'asc',
						q: null,
						near: null,
						filters: [],
					},
					version: writtenVersion(shownTable),
				})
			: null,
	);
	const page = $derived(rowsRead?.current ?? null);

	/** The table whose rows Results lists or searches: a described dataset's items, of the search in view. */
	const listed = $derived.by((): { table: string; how: string } | null => {
		if (plain) return null;
		const view = activeView();
		const table = view.searchTable(activeTable())?.row_table;
		if (table === undefined) return null;
		if (view.itemsAreRows) return { table, how: 'List its rows in Results' };
		return view.searchModes.length > 0 ? { table, how: 'Search its rows in Results' } : null;
	});
	const opens = (name: string): string =>
		plain ? 'Open its rows in Rows' : listed?.table === name ? listed.how : 'Open its rows here';

	let body = $state<HTMLElement | null>(null);

	function open(name: string): void {
		if (plain) {
			if (plainTable.table !== name) plainTable.choose(name);
			dockControl.focus('results');
		} else if (listed?.table === name) dockControl.focus('results');
		else {
			kept.rows = { table: name, offset: 0 };
			void tick().then(() => body?.focus({ preventScroll: true }));
		}
	}

	/** Back to the schema, the focus on the control that left it. */
	async function back(): Promise<void> {
		const from = kept.rows?.table;
		kept.rows = null;
		await tick();
		const control = [...(body?.querySelectorAll<HTMLElement>('[data-opens]') ?? [])].find(
			(button) => button.dataset['opens'] === from,
		);
		(control ?? body)?.focus({ preventScroll: true });
	}

	function toggle(set: SvelteSet<string>, name: string): void {
		if (!set.delete(name)) set.add(name);
	}

	const description = $derived(schema?.description ?? null);
	/** Who set a person's description, by the name the annotator keeps of them, once it answers. */
	const setBy = $derived(
		description?.declared_by === 'person' ? (standing?.record?.set_by ?? null) : null,
	);

	const footer = $derived.by((): FooterFields | undefined => {
		if (schema === null) return undefined;
		if (shownTable)
			return {
				shown: page
					? range(
							page.rows.length > 0 ? page.offset + 1 : 0,
							page.offset + page.rows.length,
							page.total,
							`rows of ${shownTable.name}`,
						)
					: null,
				ms: rowsRead?.ms ?? null,
			};
		const rows = schema.tables.reduce((sum, table) => sum + table.row_count, 0);
		const cut = schema.tables_cut.length;
		return {
			shown: `${counted(schema.tables.length + cut, 'table')} · ${counted(rows, 'row')}`,
			cut:
				cut > 0
					? {
							text: `${counted(cut, 'table')} named alone`,
							detail: `The schema of ${schema.tables.length.toLocaleString()} tables is read in full, those with a role or a connection first; the other ${cut.toLocaleString()} are named, and their rows are not counted.`,
						}
					: null,
			ms: read.ms,
		};
	});

	const MODES = [
		{
			mode: 'diagram',
			label: 'Diagram',
			title: 'The tables as cards, joined by what they name',
			Icon: Workflow,
		},
		{ mode: 'list', label: 'List', title: 'The same as one table, field by field', Icon: ListIcon },
	] as const;
</script>

{#snippet scope()}
	{#if shownTable}
		<nav class="flex min-w-0 items-center gap-1 text-xs" aria-label="Where in the schema">
			<Button variant="ghost" size="xs" onclick={() => void back()}><ChevronLeft /> Schema</Button>
			<span class="text-muted-foreground" aria-hidden="true">/</span>
			<span class="text-foreground truncate" aria-current="page">{shownTable.name}</span>
		</nav>
	{/if}
{/snippet}

{#snippet modes()}
	<FitItem id="schema-mode" steps="icon:1">
		<div class="flex items-center gap-0.5" role="group" aria-label="Schema as">
			{#each MODES as { mode, label, title, Icon } (mode)}
				<FitTip tip={title}>
					{#snippet control(props)}
						<Button
							{...props}
							variant={kept.mode === mode ? 'secondary' : 'ghost'}
							size="xs"
							aria-pressed={kept.mode === mode}
							aria-label={label}
							{title}
							onclick={() => (kept.mode = mode)}
						>
							<Icon /><span data-fit-word>{label}</span>
						</Button>
					{/snippet}
				</FitTip>
			{/each}
		</div>
	</FitItem>
	{#if kept.mode === 'diagram' && overflows}
		<FitItem id="schema-fit" steps="icon:2">
			<FitTip tip="Fit">
				{#snippet control(props)}
					<Button
						{...props}
						variant={kept.fit ? 'secondary' : 'ghost'}
						size="xs"
						aria-pressed={kept.fit}
						aria-label="Fit"
						title="Draw the whole diagram in the panel"
						onclick={() => (kept.fit = !kept.fit)}><Scan /><span data-fit-word>Fit</span></Button
					>
				{/snippet}
			</FitTip>
		</FitItem>
	{/if}
	{#if !editing}
		<FitItem id="schema-description-toggle" steps="icon:3">
			<FitTip tip="Description">
				{#snippet control(props)}
					<Button
						{...props}
						variant={described ? 'secondary' : 'ghost'}
						size="xs"
						aria-pressed={described}
						aria-label="Description"
						title="What each table and column is used as, and who said so"
						onclick={() => describing.show(dataset, !described)}
						><SlidersHorizontal /><span data-fit-word>Description</span></Button
					>
				{/snippet}
			</FitTip>
		</FitItem>
	{/if}
{/snippet}

{#snippet setDescription()}
	<GatedAction
		allowed={standing?.may_set ?? false}
		reason={standing
			? `You may not: ${standing.refusal}`
			: standingRead.error
				? `Whether you may could not be read: ${failureText(standingRead.error)}`
				: 'Reading whether you may'}
	>
		<Button variant="outline" size="xs" onclick={() => describing.edit(dataset)}>{act}</Button>
	</GatedAction>
{/snippet}

{#snippet more()}
	<PanelHelp
		title="How to read the schema"
		items={[
			'A card is a table: its role, its rows and version, its fields with their types, and its indexes.',
			'A wire runs from a field to the field of another table it names. Point at a card or a wire to see its connections alone.',
			'Dashed is suggested: nothing describes the dataset, and this is what its tables tell.',
			'A warning on an index means rows were added since it was built; one on deleted rows, that compacting the table would reclaim them.',
			'List says the same field by field, with each whole type.',
			'Description lists each role beside the tables. Point at one to see where it sits.',
		]}
	/>
{/snippet}

{#snippet controls()}
	{#if shownTable}
		{#if page && page.total > page.limit}
			<nav class="flex items-center gap-0.5" aria-label="Row pages">
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label="Previous page"
					disabled={page.offset === 0}
					onclick={() =>
						kept.rows && (kept.rows.offset = Math.max(0, kept.rows.offset - PAGE_ROWS))}
					><ChevronLeft /></Button
				>
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label="Next page"
					disabled={page.offset + page.rows.length >= page.total}
					onclick={() => kept.rows && (kept.rows.offset += PAGE_ROWS)}><ChevronRight /></Button
				>
			</nav>
		{/if}
	{:else if description}
		<FitItem id="schema-description" steps="hide:3">
			<span
				class="text-muted-foreground"
				data-testid="schema-description"
				title={description.problem ?? undefined}
			>
				{descriptionText(description)}
				{#if description.declared_by === 'person'}
					{#if setBy}<span title={description.set_by ?? undefined}>{setBy}</span>{:else}<Subject
							value={description.set_by}
						/>{/if}{#if description.set_at}, {formatDay(description.set_at)}{/if}
				{/if}
			</span>
		</FitItem>
	{/if}
{/snippet}

<PanelFrame
	name="Schema"
	scope={shownTable ? scope : undefined}
	modes={schema && !shownTable ? modes : undefined}
	{more}
	{footer}
	controls={schema ? controls : undefined}
	action={schema && !shownTable && !editing ? setDescription : undefined}
>
	<Tooltip.Provider delayDuration={200}>
		<div class="@container flex h-full min-h-0">
			<div
				bind:this={body}
				tabindex="-1"
				class={[
					'h-full min-h-0 min-w-0 flex-1 overflow-auto outline-none',
					paned && '@max-[36rem]:hidden',
					schema && kept.mode === 'diagram' && !shownTable && 'canvas',
				]}
				{@attach observeSize((width, height) => (size = { width, height }))}
			>
				{#if read.error && !schema}
					<div class="grid h-full place-items-center">
						<ReadFailure
							what="The schema could not be read."
							error={read.error}
							onretry={() => void read.refresh()}
						/>
					</div>
				{:else if !schema}
					<p class="text-muted-foreground grid h-full place-items-center text-sm" role="status">
						Reading the tables…
					</p>
				{:else if shownTable}
					{#if rowsRead?.error && !page}
						<div class="grid h-full place-items-center">
							<ReadFailure
								what="The rows could not be read."
								error={rowsRead.error}
								onretry={() => void rowsRead?.refresh()}
							/>
						</div>
					{:else if page && page.total === 0}
						<p class="text-muted-foreground grid h-full place-items-center text-sm">
							This table holds no rows.
						</p>
					{:else if page}
						<TableRows {page} table={shownTable.name} />
					{:else}
						<p class="text-muted-foreground grid h-full place-items-center text-sm" role="status">
							Reading the rows…
						</p>
					{/if}
				{:else}
					{#if schema.tables.length === 0}
						<Empty.Root size="sm" class="py-12">
							<Empty.Header>
								<Empty.Media variant="icon"><Workflow /></Empty.Media>
								<Empty.Title>No table to show</Empty.Title>
								<Empty.Description>This dataset holds no table that can be read.</Empty.Description>
							</Empty.Header>
						</Empty.Root>
					{:else if kept.mode === 'list'}
						<SchemaList
							schema={drawn ?? schema}
							{marked}
							{picking}
							{folded}
							onfold={(name) => toggle(folded, name)}
							onopen={open}
							{opens}
						/>
					{:else if diagram}
						<SchemaDiagram
							schema={drawn ?? schema}
							{marked}
							{picking}
							{diagram}
							{scale}
							unfolded={shownWhole}
							onfold={(name) => toggle(unfolded, name)}
							onopen={open}
							{opens}
						/>
					{/if}
					<SchemaRest
						{schema}
						listed={kept.mode === 'diagram' ? (diagram?.listed ?? []) : []}
						onopen={open}
						{opens}
					/>
				{/if}
			</div>
			{#if schema && paned}
				<DescriptionPane
					{dataset}
					description={schema.description}
					{suggestion}
					{standing}
					{form}
					failure={suggestionRead?.error ?? standingRead.error}
					{act}
					onpoint={(places) => (pointedAt = places)}
					onrole={() => void showRole()}
				/>
			{/if}
		</div>
	</Tooltip.Provider>
</PanelFrame>

<style>
	/* The diagram's ground: the page's own surface under a quiet dot grid, so the cards stand out from it. */
	.canvas {
		background-color: var(--background);
		background-image: radial-gradient(circle, var(--border-strong) 0.5px, transparent 1px);
		background-size: 20px 20px;
	}
</style>
