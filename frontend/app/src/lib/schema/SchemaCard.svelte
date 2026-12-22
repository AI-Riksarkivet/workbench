<script lang="ts">
	/**
	 * One table of the schema as a card, drawn to the heights the layout counted on (`PART`, `diagram.ts`), so the wires
	 * meet its fields' rows: its name and role, its rows and version, its fields with their types and marks, its indexes
	 * with how much of the table each covers, and, where it is worth saying, its fragments and deleted rows. A field the
	 * description uses is in the foreground, the rest are muted.
	 */
	import { AlertTriangle, ChevronDown, ChevronUp, Layers, Zap } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import * as Tooltip from '@ui-kit/core/tooltip';
	import type { DatasetSchema } from '#lib/api/datasets.api.ts';
	import { placed, type Picking } from '#lib/describe/picking.ts';
	import type { Place } from '#lib/describe/form.ts';
	import UsePicker from '#lib/describe/UsePicker.svelte';
	import { counted } from '#lib/dock/panel-footer.ts';
	import VersionButton from '#lib/dock/VersionButton.svelte';
	import { FOLD, INDEX_LINES, PART, type CardPlan } from './diagram.ts';
	import FieldMarks from './FieldMarks.svelte';
	import OpenRows from './OpenRows.svelte';
	import { tableIcon } from './role-icons.ts';
	import {
		coverage,
		indexKind,
		isKey,
		referencesOf,
		rolesOf,
		storage,
		typeText,
		usesOf,
	} from './words.ts';

	let {
		schema,
		plan,
		lit,
		dimmed,
		on,
		could,
		picking,
		faults,
		unfolded,
		onfold,
		onopen,
		opens,
	}: {
		schema: Pick<DatasetSchema, 'connections'>;
		plan: CardPlan;
		/** The fields of this card a lit connection joins. */
		lit: ReadonlySet<string>;
		dimmed: boolean;
		/** The card itself is lit: a connection joins it, or the role pointed at sits on it. */
		on: boolean;
		/** Where the role pointed at could sit. */
		could: readonly Place[];
		/** Gives a role to the table or a field of it, while the description is being edited. */
		picking: Picking | null;
		/** What the last check found at fault, by `<table>.<column>`. */
		faults: ReadonlyMap<string, readonly string[]> | null;
		unfolded: boolean;
		onfold: () => void;
		onopen: () => void;
		/** What opening its rows shows, in words. */
		opens: string;
	} = $props();

	const id = $props.id();
	const table = $derived(plan.table);
	const roles = $derived(rolesOf(table));
	const suggested = $derived(table.roles.some((played) => played.suggested));
	const Icon = $derived(tableIcon(table));
	const stored = $derived(storage(table));
	const more = $derived(table.indexes.length - INDEX_LINES + table.indexes_cut);
	const joined = (field: string): boolean =>
		isKey(table, field) || referencesOf(schema, table.name, field).length > 0;
</script>

<article
	aria-labelledby="{id}-name"
	data-schema-table={table.name}
	data-dimmed={dimmed || undefined}
	class={[
		'bg-card @container absolute flex flex-col overflow-hidden rounded-lg border transition-colors duration-(--duration-fast) [&>*]:transition-opacity [&>*]:duration-(--duration-fast)',
		suggested && 'border-dashed',
		on ? 'border-primary' : 'border-border-strong',
		dimmed && '[&>*]:opacity-35',
	]}
	style:left="{plan.x}px"
	style:top="{plan.y}px"
	style:width="{plan.width}px"
	style:height="{plan.height}px"
>
	<header
		class="border-border flex shrink-0 items-center gap-2 border-b pr-1 pl-2"
		style:height="{PART.head}px"
	>
		<span
			class="bg-secondary text-secondary-foreground hidden size-7 shrink-0 place-items-center rounded-sm @[10.5rem]:grid"
			aria-hidden="true"><Icon class="size-3.5" /></span
		>
		<div class="min-w-0 flex-1 leading-tight">
			<div class="flex items-center gap-1">
				<h3
					id="{id}-name"
					class="text-foreground min-w-0 flex-1 truncate text-sm"
					title={table.name}
				>
					{table.name}
				</h3>
				<VersionButton table={table.name} version={table.version} />
				<OpenRows table={table.name} {opens} {onopen} />
			</div>
			<p class="text-muted-foreground flex items-center gap-2 pr-1 text-[11px]">
				{#snippet role()}
					<span class="min-w-0 flex-1 truncate text-left" title={roles.join(', ') || undefined}
						>{roles.length === 0 ? 'No role' : roles.join(', ')}{suggested
							? ', suggested'
							: ''}</span
					>
				{/snippet}
				{#if picking && picking.offers(table.name, null).length > 0}
					<UsePicker
						{picking}
						table={table.name}
						class={[
							'text-foreground hover:bg-accent focus-visible:ring-ring -ml-1 flex min-w-0 flex-1 items-center gap-1 rounded-xs border px-1 outline-none focus-visible:ring-2',
							!placed(could, table.name, null)
								? 'border-transparent'
								: ['border-primary', !on && 'border-dashed'],
						]}
					>
						{@render role()}<ChevronDown class="size-3 shrink-0" aria-hidden="true" />
					</UsePicker>
				{:else}
					{@render role()}
				{/if}
				<span class="shrink-0 tabular-nums">{counted(table.row_count, 'row')}</span>
			</p>
		</div>
	</header>

	<ul aria-label="Fields of {table.name}" style:padding-block="{PART.pad}px">
		{#each plan.fields as field (field.name)}
			{@const uses = usesOf(table, field.name)}
			{@const said = uses.some((use) => use.toLowerCase() === field.name)
				? undefined
				: uses.find((use) => use !== 'Key')}
			<li
				data-schema-field={field.name}
				class={[
					'relative flex items-center gap-1.5 px-2 text-xs transition-colors duration-(--duration-fast)',
					lit.has(field.name) && 'bg-secondary',
				]}
				data-could={placed(could, table.name, field.name) || undefined}
				style:height="{PART.row}px"
				title={uses.length > 0 ? `${field.name}: ${uses.join(', ').toLowerCase()}` : field.name}
			>
				{#if picking}
					<UsePicker
						{picking}
						table={table.name}
						column={field.name}
						class={[
							'hover:bg-accent focus-visible:ring-ring absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-inset',
							placed(could, table.name, field.name) &&
								(lit.has(field.name)
									? 'border-primary border'
									: 'border-primary border border-dashed'),
						]}
					/>
				{/if}
				<span
					class={[
						'pointer-events-none relative min-w-0 truncate',
						uses.length > 0 || joined(field.name) ? 'text-foreground' : 'text-muted-foreground',
					]}>{field.name}</span
				>
				<FieldMarks
					{schema}
					{table}
					{field}
					faults={faults?.get(`${table.name}.${field.name}`) ?? []}
				/>
				{#if said}
					<!-- What the description uses it for, where the card is wide enough to say it. -->
					<span
						class="text-muted-foreground pointer-events-none relative hidden min-w-0 flex-1 truncate text-right text-[11px] @[17rem]:block"
						>{said}</span
					>
				{/if}
				<span
					class="text-muted-foreground relative ml-auto max-w-[55%] shrink-0 truncate pl-1 text-right font-mono text-[10px] @[17rem]:w-20"
					title="{field.arrow_type}{field.nullable ? '' : ', never null'}">{typeText(field)}</span
				>
			</li>
		{/each}
	</ul>

	{#if table.fields.length + table.fields_cut > FOLD}
		<div class="flex shrink-0 items-start px-1" style:height="{PART.fold}px">
			{#if table.fields.length > FOLD}
				<Button
					variant="ghost"
					size="xs"
					class="h-5.5 px-1"
					aria-expanded={unfolded}
					onclick={onfold}
				>
					{#if unfolded}<ChevronUp /> Show {FOLD}{:else}<ChevronDown /> {plan.folded} more{/if}
				</Button>
			{/if}
			{#if table.fields_cut > 0}
				<span class="text-muted-foreground px-1 py-0.5 text-[11px]"
					>{table.fields_cut.toLocaleString()} not read</span
				>
			{/if}
		</div>
	{/if}

	{#if table.indexes.length > 0}
		<ul
			aria-label="Indexes of {table.name}"
			class="border-border shrink-0 border-t"
			style:padding-block="{(PART.rule - 1) / 2}px"
		>
			{#each table.indexes.slice(0, INDEX_LINES) as index (index.name)}
				{@const behind = coverage(index)}
				{@const total = index.indexed_rows + index.unindexed_rows}
				<li class="flex items-center gap-1.5 px-2 text-[11px]" style:height="{PART.index}px">
					<Zap class="text-muted-foreground size-3 shrink-0" aria-hidden="true" />
					<span class="text-foreground shrink-0">{indexKind(index)}</span>
					<span
						class="text-muted-foreground min-w-0 flex-1 truncate"
						title={index.columns.join(', ')}>{index.columns.join(', ')}</span
					>
					{#if behind !== null}
						<Tooltip.Root>
							<Tooltip.Trigger
								class="text-foreground focus-visible:ring-ring flex shrink-0 items-center gap-1 tabular-nums outline-none focus-visible:ring-2"
							>
								<AlertTriangle class="text-warning size-3" aria-hidden="true" />
								<span aria-hidden="true"
									>{Math.min(99, Math.floor((100 * index.indexed_rows) / total))}% covered</span
								>
								<span class="sr-only">{behind}</span>
							</Tooltip.Trigger>
							<Tooltip.Content class="max-w-72 text-xs">{behind}</Tooltip.Content>
						</Tooltip.Root>
					{:else}
						<span class="text-muted-foreground shrink-0">all rows</span>
					{/if}
				</li>
			{/each}
			{#if more > 0}
				<li
					class="text-muted-foreground flex items-center px-2 text-[11px]"
					style:height="{PART.index}px"
				>
					{counted(more, 'more index', 'more indexes')}, in List
				</li>
			{/if}
		</ul>
	{/if}

	{#if stored}
		<div
			class="border-border flex shrink-0 items-center border-t px-2 text-[11px]"
			style:height="{PART.health}px"
		>
			<Tooltip.Root>
				<Tooltip.Trigger
					class="text-muted-foreground focus-visible:ring-ring flex min-w-0 items-center gap-1.5 outline-none focus-visible:ring-2"
				>
					{#if stored.marked}
						<AlertTriangle class="text-warning size-3 shrink-0" aria-hidden="true" />
					{:else}
						<Layers class="size-3 shrink-0" aria-hidden="true" />
					{/if}
					<span class="truncate">{stored.text}</span>
				</Tooltip.Trigger>
				<Tooltip.Content class="max-w-72 text-xs">{stored.detail}</Tooltip.Content>
			</Tooltip.Root>
		</div>
	{/if}
</article>
