<script lang="ts">
	/**
	 * What stands beside the schema's drawn tables: those nothing connects, with what each holds and its rows to open;
	 * those that could not be read, each with why; and those past the viewer's bound, by name.
	 */
	import { Table2, TriangleAlert } from '@lucide/svelte';
	import type { DatasetSchema, SchemaTable } from '#lib/api/datasets.api.ts';
	import { counted } from '#lib/dock/panel-footer.ts';
	import OpenRows from './OpenRows.svelte';

	let {
		schema,
		listed,
		onopen,
		opens,
	}: {
		schema: Pick<DatasetSchema, 'unreadable' | 'tables_cut'>;
		listed: readonly SchemaTable[];
		onopen: (table: string) => void;
		opens: (table: string) => string;
	} = $props();

	const unreadable = $derived(Object.entries(schema.unreadable));
	const id = $props.id();
</script>

{#if listed.length > 0}
	<section aria-labelledby="{id}-listed" class="border-border bg-card border-t px-4 py-3 text-xs">
		<h3 id="{id}-listed" class="text-foreground mb-1.5">Not connected</h3>
		<ul class="flex flex-wrap gap-2">
			{#each listed as table (table.name)}
				<li class="border-border-strong flex items-center gap-2 border py-1 pr-1 pl-2">
					<Table2 class="text-muted-foreground size-3.5" aria-hidden="true" />
					<span class="text-foreground">{table.name}</span>
					<span class="text-muted-foreground tabular-nums"
						>{counted(table.row_count, 'row')} · {counted(
							table.fields.length + table.fields_cut,
							'field',
						)}</span
					>
					<OpenRows
						table={table.name}
						opens={opens(table.name)}
						onopen={() => onopen(table.name)}
					/>
				</li>
			{/each}
		</ul>
	</section>
{/if}
{#if unreadable.length > 0}
	<section
		aria-labelledby="{id}-unreadable"
		class="border-border bg-card border-t px-4 py-3 text-xs"
	>
		<h3 id="{id}-unreadable" class="text-foreground mb-1.5">Could not be read</h3>
		<ul class="space-y-1">
			{#each unreadable as [name, reason] (name)}
				<li class="flex items-start gap-2">
					<TriangleAlert class="text-warning mt-0.5 size-3 shrink-0" aria-hidden="true" />
					<span
						><span class="text-foreground">{name}</span>
						<span class="text-muted-foreground">{reason}</span></span
					>
				</li>
			{/each}
		</ul>
	</section>
{/if}
{#if schema.tables_cut.length > 0}
	<section aria-labelledby="{id}-cut" class="border-border bg-card border-t px-4 py-3 text-xs">
		<h3 id="{id}-cut" class="text-foreground mb-1.5">
			{counted(schema.tables_cut.length, 'more table')}, named alone
		</h3>
		<p class="text-muted-foreground">{schema.tables_cut.join(', ')}</p>
	</section>
{/if}
