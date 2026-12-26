<script lang="ts">
	/**
	 * The schema as one table: each of the dataset's tables a group of rows under its own heading row, with what its card
	 * says and what a card has no room for (every field's whole Arrow type, whether it may be null, what the description
	 * uses it for, what it names, its indexes and what each leaves uncovered). A heading folds its table's fields.
	 */
	import { AlertTriangle, ChevronDown, ChevronRight, ShieldAlert } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import * as Table from '@ui-kit/core/table';
	import type { DatasetSchema, SchemaTable } from '#lib/api/datasets.api.ts';
	import UsePicker from '#lib/describe/UsePicker.svelte';
	import { placed, type Lit, type Picking } from '#lib/describe/picking.ts';
	import { counted } from '#lib/dock/panel-footer.ts';
	import { tableIcon } from './role-icons.ts';
	import { coverage, indexKind, isKey, referencesOf, rolesOf, storage, usesOf } from './words.ts';

	let {
		schema,
		folded,
		onfold,
		onopen,
		opens,
		marked = null,
		picking = null,
		faults = null,
	}: {
		schema: DatasetSchema;
		folded: ReadonlySet<string>;
		onfold: (table: string) => void;
		onopen: (table: string) => void;
		opens: (table: string) => string;
		/** Where a role of the description pointed at beside the list sits, and where else it could. */
		marked?: Lit | null;
		/** Gives a role to a table or a field, while the description is being edited. */
		picking?: Picking | null;
		/** What the last check found at fault, by `<table>.<column>`. */
		faults?: ReadonlyMap<string, readonly string[]> | null;
	} = $props();

	/** Whether any table references another: with none, no column says so. */
	const joined = $derived(schema.connections.length > 0);
	const across = $derived(4 + (joined ? 1 : 0) + (faults ? 1 : 0));
	/** A use offered in the list: the words it is, and a mark that they open. */
	const PICK =
		'text-foreground hover:bg-accent focus-visible:ring-ring inline-flex items-center gap-1 rounded-xs border border-transparent px-1.5 py-0.5 text-left outline-none focus-visible:ring-2';
	/** What a field is for, the key first. */
	const usesText = (table: SchemaTable, field: string): string => {
		const uses = usesOf(table, field).filter((use) => use !== 'Key');
		return [...(isKey(table, field) ? ['Key'] : []), ...uses].join(', ');
	};
</script>

<!-- The element itself and not `Table.Root`, whose own scroll container its heading could not stick through. -->
<table class="w-full text-xs" aria-label="Tables and their fields">
	<Table.Header class="bg-card sticky top-0 z-10">
		<Table.Row class="hover:bg-transparent">
			<Table.Head class="h-8 pl-9 text-xs">Field</Table.Head>
			<Table.Head class="h-8 text-xs">Type</Table.Head>
			<Table.Head class="h-8 text-xs">Used as</Table.Head>
			{#if joined}<Table.Head class="h-8 text-xs">References</Table.Head>{/if}
			<Table.Head class="h-8 text-xs">Index</Table.Head>
			{#if faults}<Table.Head class="h-8 text-xs">Check</Table.Head>{/if}
		</Table.Row>
	</Table.Header>
	{#each schema.tables as table (table.name)}
		{@const open = !folded.has(table.name)}
		{@const Icon = tableIcon(table)}
		{@const roles = rolesOf(table)}
		{@const stored = storage(table)}
		<Table.Body data-schema-group={table.name}>
			<Table.Row class="bg-muted/50 hover:bg-muted/50">
				<th scope="rowgroup" colspan={across} class="px-2 py-1.5 text-left font-normal">
					<div class="flex flex-wrap items-center gap-x-3 gap-y-1">
						<button
							type="button"
							class="focus-visible:ring-ring flex min-w-0 items-center gap-2 text-sm outline-none focus-visible:ring-2"
							aria-expanded={open}
							onclick={() => onfold(table.name)}
						>
							{#if open}<ChevronDown class="text-muted-foreground size-3.5" />{:else}<ChevronRight
									class="text-muted-foreground size-3.5"
								/>{/if}
							<Icon class="text-primary size-3.5" aria-hidden="true" />
							<span class="text-foreground">{table.name}</span>
						</button>
						{#snippet role(none = '')}
							{roles.join(', ') || none}{table.roles.some(
								(played) => played.suggested,
							)
								? ', suggested'
								: ''}
						{/snippet}
						{#if picking && picking.offers(table.name, null).length > 0}
							<UsePicker
								{picking}
								table={table.name}
								class={[
									PICK,
									placed(marked?.could ?? [], table.name, null) && 'border-primary border-dashed',
								]}
								>{@render role('No role')}<ChevronDown
									class="size-3"
									aria-hidden="true"
								/></UsePicker
							>
						{:else if roles.length > 0}
							<span class="text-muted-foreground">{@render role()}</span>
						{/if}
						<span class="text-muted-foreground tabular-nums"
							>{counted(table.row_count, 'row')} · v{table.version} · {counted(
								table.fields.length + table.fields_cut,
								'field',
							)}</span
						>
						{#if stored}
							<span class="text-muted-foreground flex items-center gap-1" title={stored.detail}>
								{#if stored.marked}<AlertTriangle
										class="text-warning size-3"
										aria-hidden="true"
									/>{/if}
								{stored.text}
							</span>
						{/if}
						<Button
							variant="ghost"
							size="xs"
							class="ml-auto"
							aria-label="Open rows of {table.name}"
							title={opens(table.name)}
							data-opens={table.name}
							onclick={() => onopen(table.name)}>Open rows</Button
						>
					</div>
				</th>
			</Table.Row>
			{#if open}
				{#each table.fields as field (field.name)}
					{@const names = referencesOf(schema, table.name, field.name)}
					{@const indexes = table.indexes.filter((index) => index.columns.includes(field.name))}
					<Table.Row
						class={[placed(marked?.on ?? [], table.name, field.name) && 'bg-secondary']}
						data-could={placed(marked?.could ?? [], table.name, field.name) || undefined}
					>
						<th scope="row" class="text-foreground px-2.5 py-1.5 pl-9 text-left font-normal"
							>{field.name}</th
						>
						<Table.Cell
							class="text-muted-foreground min-w-28 py-1.5 font-mono text-xs [overflow-wrap:anywhere] whitespace-normal"
							>{field.arrow_type}{#if !field.nullable}<span class="font-sans">, never null</span
								>{/if}</Table.Cell
						>
						<Table.Cell class="min-w-24 py-1.5 whitespace-normal"
							>{#if picking && picking.offers(table.name, field.name).length > 0}
								{@const used = usesText(table, field.name)}
								<UsePicker
									{picking}
									table={table.name}
									column={field.name}
									class={[
										PICK,
										'-my-1',
										used === '' && 'text-muted-foreground',
										placed(marked?.could ?? [], table.name, field.name) &&
											'border-primary border-dashed',
									]}>{used === '' ? 'Not used' : used}<ChevronDown
										class="size-3 shrink-0"
										aria-hidden="true"
									/></UsePicker>
							{:else}{usesText(table, field.name)}{/if}</Table.Cell
						>
						{#if joined}
							<Table.Cell class="py-1.5">
								{#each names as { connection, column } (`${connection.references}.${column}`)}
									<span class="block"
										>{connection.references}.{column}{#if connection.suggested}<span
												class="text-muted-foreground">, suggested</span
											>{/if}</span
									>
								{/each}
							</Table.Cell>
						{/if}
						<Table.Cell class="min-w-24 py-1.5 whitespace-normal">
							{#each indexes as index (index.name)}
								{@const behind = coverage(index)}
								{@const noted =
									(index.method ? ` ${index.method}` : '') +
									(behind
										? `, ${index.unindexed_rows.toLocaleString()} of ${counted(index.indexed_rows + index.unindexed_rows, 'row')} not indexed`
										: '')}
								<span class="flex items-start gap-1" title={behind ?? index.name}>
									{#if behind}<AlertTriangle
											class="text-warning mt-0.5 size-3 shrink-0"
											aria-hidden="true"
										/>{/if}
									<span>{indexKind(index)}<span class="text-muted-foreground">{noted}</span></span>
								</span>
							{/each}
						</Table.Cell>
						{#if faults}
							<Table.Cell class="min-w-32 py-1.5 whitespace-normal">
								{#each faults.get(`${table.name}.${field.name}`) ?? [] as fault (fault)}
									<span class="flex items-start gap-1">
										<ShieldAlert
											class="text-destructive mt-0.5 size-3 shrink-0"
											aria-hidden="true"
										/><span>{fault}</span>
									</span>
								{/each}
							</Table.Cell>
						{/if}
					</Table.Row>
				{/each}
				{#if table.fields_cut > 0}
					<Table.Row>
						<Table.Cell colspan={across} class="text-muted-foreground py-1.5 pl-9"
							>{counted(table.fields_cut, 'more field')}, past what is read of one table</Table.Cell
						>
					</Table.Row>
				{/if}
			{/if}
		</Table.Body>
	{/each}
</table>
