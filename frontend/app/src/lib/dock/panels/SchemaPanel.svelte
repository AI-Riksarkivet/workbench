<script module lang="ts">
	import { SvelteSet } from 'svelte/reactivity';

	/** What the reader chose, kept across the dock remounting the panel (moved, maximized, popped out): the mode for the
	 *  page's life, the rest started afresh for another dataset. */
	const kept = $state<{
		dataset: string | null;
		mode: 'diagram' | 'list';
		fit: boolean;
		/** The table whose rows stand in for the schema, and where its page starts. */
		rows: { table: string; offset: number; filters: readonly RowFilter[] } | null;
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
	 * "Check" counts the keys and references that do not hold, when a person asks (`#lib/schema/check.svelte.ts`): its
	 * report stands in the same place, marks each column it found at fault, and opens the rows it counts.
	 *
	 * A table's rows open from its card: a plain dataset's in Rows, on that table; a described one's items in Results, and
	 * any other table's as plain rows in this panel, with the way back to the schema in its toolbar.
	 */
	import {
		ChevronLeft,
		ChevronRight,
		List as ListIcon,
		Scan,
		ShieldCheck,
		SlidersHorizontal,
		Workflow,
	} from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import * as Empty from '@ui-kit/core/empty';
	import { GatedAction } from '@ui-kit/core/gated-action';
	import * as Tooltip from '@ui-kit/core/tooltip';
	import { activeTable, activeView } from '@workbench/explorer-api/descriptor';
	import { tick } from 'svelte';
	import {
		datasetSchema,
		tableRows,
		type DatasetFacts,
		type PlainPage,
	} from '#lib/api/datasets.api.ts';
	import { descriptorStanding, descriptorSuggestion } from '#lib/api/descriptors.api.ts';
	import { writtenVersion } from '#lib/api/reading.ts';
	import { formatDay } from '#lib/dates.ts';
	import DescriptionPane from '#lib/describe/DescriptionPane.svelte';
	import type { RowFilter } from '@workbench/explorer-api/row-filters';
	import FilterChip from '#lib/dock/FilterChip.svelte';
	import { filterLabel } from '#lib/explore/filters/filters.ts';
	import CheckPane from '#lib/schema/CheckPane.svelte';
	import { checking } from '#lib/schema/check.svelte.ts';
	import { columnFaults } from '#lib/schema/findings.ts';
	import { describing } from '#lib/describe/describe.svelte.ts';
	import { drafted } from '#lib/describe/draft.ts';
	import { describeForm, describedForm, offersAt, take, type Place } from '#lib/describe/form.ts';
	import type { Lit, Picking } from '#lib/describe/picking.ts';
	import { failureText } from '#lib/failure.ts';
	import { pageActions } from '#lib/shell/page-actions.svelte.ts';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import FitItem from '#lib/dock/FitItem.svelte';
	import FitTip from '#lib/dock/FitTip.svelte';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import ReadFailure from '#lib/dock/ReadFailure.svelte';
	import { reasonsOf, undescribed } from '#lib/dock/status.ts';
	import { range, rangeOfMore, type FooterFields } from '#lib/dock/panel-footer.ts';
	import { observeSize } from '@ui-kit/core/element-size';
	import Subject from '#lib/identity/Subject.svelte';
	import { plain as plainTable } from '#lib/plain/plain.svelte.ts';
	import SchemaDiagram from '#lib/schema/SchemaDiagram.svelte';
	import SchemaList from '#lib/schema/SchemaList.svelte';
	import SchemaRest from '#lib/schema/SchemaRest.svelte';
	import TableRows from '#lib/schema/TableRows.svelte';
	import { planDiagram, type Diagram } from '#lib/schema/diagram.ts';
	import { DESCRIBED_BY } from '#lib/schema/words.ts';
	import { counted, asSentence } from '#lib/words.ts';

	let { dataset, plain, facts }: { dataset: string; plain: boolean; facts: DatasetFacts | null } =
		$props();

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
	const form = $derived.by(() => {
		if (!suggestion || !standing) return null;
		const recorded = standing.record?.answers ?? {};
		return editing
			? describeForm(suggestion, describing.given ?? recorded, standing.writable)
			: describedForm(suggestion, recorded);
	});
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
	/** That nothing describes the dataset, or that its description could not be used, whole or in part, in the words the
	 *  status bar has for it while this panel is not shown; from the page's facts, so it is said while the schema is read
	 *  too, and once it could not be. */
	const lacking = $derived(facts ? undescribed(facts, standing?.record?.dead ?? false) : null);
	/** What setting the description is called. */
	const act = $derived(lacking?.act ?? 'Edit description');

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
	/** The check's report stands in the description's place, and beside the rows it opened. */
	const checked = $derived(checking.isOpen(dataset) && !described);
	const report = $derived(checking.report(dataset));
	/** The columns the last check found at fault, while it is of what the page shows. */
	const faults = $derived(
		schema && report && !editing && checking.outdated(schema) === null
			? columnFaults(report)
			: null,
	);

	/** Show one of the two panes, or neither. */
	function pane(which: 'description' | 'check' | null): void {
		describing.show(dataset, which === 'description');
		checking.show(dataset, which === 'check');
	}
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
						filters: [...kept.rows.filters],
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

	/** Open `name`'s rows, those `filters` admit alone where a finding of the check named them. */
	function open(name: string, filters: readonly RowFilter[] = []): void {
		if (plain) {
			if (plainTable.table !== name) plainTable.choose(name);
			if (filters.length > 0) {
				plainTable.reset();
				plainTable.filterBy(filters);
			}
			dockControl.focus('results');
		} else if (listed?.table === name && filters.length === 0) dockControl.focus('results');
		else {
			kept.rows = { table: name, offset: 0, filters };
			void tick().then(() => body?.focus({ preventScroll: true }));
		}
	}

	/** Press Check: the first press runs one, and later ones show and hide its report. */
	function check(): void {
		if (checked) pane(null);
		else showCheck();
	}
	function showCheck(): void {
		pane('check');
		if (schema && report === null && !checking.running(dataset)) void checking.run(schema);
	}
	$effect(() =>
		pageActions.offer(() => [
			{
				key: 'check-keys',
				title: 'Check its keys and references',
				icon: ShieldCheck,
				unavailable:
					schema === null
						? 'the schema is not read yet'
						: editing
							? 'its description is being edited'
							: undefined,
				run: showCheck,
			},
		]),
	);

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

	function pageShown(of: PlainPage, table: string): string {
		const first = of.rows.length > 0 ? of.offset + 1 : 0;
		const last = of.offset + of.rows.length;
		return of.counted
			? range(first, last, of.total, `rows of ${table}`)
			: rangeOfMore(first, last, `rows of ${table}`);
	}

	/** What the footer says: that nothing describes the dataset first, so that is what stays where there is no room for the
	 *  rest; then the rows. How many tables there are is the status bar's. */
	const footer = $derived.by((): FooterFields | undefined => {
		if (schema === null) return lacking === null ? undefined : { shown: lacking.text };
		if (shownTable)
			return {
				shown: page ? pageShown(page, shownTable.name) : null,
				ms: rowsRead?.ms ?? null,
			};
		const rows = schema.tables.reduce((sum, table) => sum + table.row_count, 0);
		const cut = schema.tables_cut.length;
		const problem = facts?.problem ?? null;
		return {
			shown: `${lacking === null ? '' : `${lacking.text} · `}${counted(rows, 'row')}`,
			// The description's pane says why itself.
			notes: described
				? []
				: [
						...(lacking !== null && problem !== null ? [`It could not be used: ${problem}`] : []),
						...reasonsOf(facts?.left_out ?? {}),
					],
			cut:
				cut > 0
					? {
							text: `${counted(cut, 'table')} named alone`,
							detail: `The schema of ${schema.tables.length.toLocaleString()} tables is read in full, those with a role or a connection first; ${cut === 1 ? 'the other one is named, and its' : `the other ${cut.toLocaleString()} are named, and their`} rows are not counted.`,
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
						onclick={() => pane(described ? null : 'description')}
						><SlidersHorizontal /><span data-fit-word>Description</span></Button
					>
				{/snippet}
			</FitTip>
		</FitItem>
		<FitItem id="schema-check" steps="icon:3">
			<FitTip tip="Check">
				{#snippet control(props)}
					<Button
						{...props}
						variant={checked ? 'secondary' : 'ghost'}
						size="xs"
						aria-pressed={checked}
						aria-label="Check"
						title="Count the empty keys, the repeated keys and the references to rows that are not there"
						onclick={check}><ShieldCheck /><span data-fit-word>Check</span></Button
					>
				{/snippet}
			</FitTip>
		</FitItem>
	{/if}
	<!-- Last: it comes and goes as a pane opens beside the diagram, and moves no button under the pointer. -->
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
{/snippet}

{#snippet filters()}
	{#each kept.rows?.filters ?? [] as filter (filterLabel(filter))}
		<FilterChip
			label={filterLabel(filter)}
			clear="Clear the filter {filterLabel(filter)}"
			onclear={() =>
				kept.rows &&
				(kept.rows = {
					...kept.rows,
					offset: 0,
					filters: kept.rows.filters.filter((held) => held !== filter),
				})}
		/>
	{/each}
{/snippet}

{#snippet setDescription()}
	<GatedAction
		allowed={standing?.may_set ?? false}
		reason={standing
			? asSentence(standing.refusal ?? '')
			: standingRead.error
				? `Whether you may could not be read: ${failureText(standingRead.error)}`
				: 'Reading whether you may'}
	>
		<Button variant="ghost" size="xs" onclick={() => describing.edit(dataset)}>{act}</Button>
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
			'Check reads the keys and references, when you ask, and lists the rows that break them.',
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
	{:else if description?.declared_by}
		<FitItem id="schema-description" steps="hide:3">
			<span class="text-muted-foreground" data-testid="schema-description">
				{DESCRIBED_BY[description.declared_by]}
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
	filters={shownTable && kept.rows && kept.rows.filters.length > 0 ? filters : undefined}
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
					(paned || (checked && !shownTable)) && '@max-[36rem]:hidden',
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
							{kept.rows && kept.rows.filters.length > 0
								? 'No row meets these filters.'
								: 'This table holds no rows.'}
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
							{faults}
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
							{faults}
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
			{#if schema && checked}
				<CheckPane {schema} onrows={open} />
			{:else if schema && paned}
				<DescriptionPane
					{dataset}
					description={schema.description}
					tables={schema.tables}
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
