<script module lang="ts">
	/** What else narrows the panel: a selection listed, the words searched for. */
	export interface OtherChip {
		id: string;
		label: string;
		title?: string | undefined;
		/** The remove button's name: what it clears. */
		clear: string;
		onclear: () => void;
	}
</script>

<script lang="ts">
	/**
	 * A panel's Filters: the button a filter is added from, and each filter as a chip that is pressed to change it or
	 * removed, with whatever else narrows the panel as a chip beside them. One for every panel that lists or lights what a
	 * dataset's filters admit (Results and the Atlas, Rows and a set-up map): they show the same filters, and what one
	 * changes the others follow.
	 *
	 * A chip the line has no room for is listed in the button's popover, which the button counts.
	 */
	import { ListFilter, X } from '@lucide/svelte';
	import type { Distribution } from '@workbench/atlas';
	import { TOPIC, type RowFilter } from '@workbench/explorer-api/row-filters';
	import { Button, buttonVariants } from '@ui-kit/core/button';
	import * as Popover from '@ui-kit/core/popover';
	import FilterChip from '#lib/dock/FilterChip.svelte';
	import FitItem from '#lib/dock/FitItem.svelte';
	import FitTip from '#lib/dock/FitTip.svelte';
	import { useFit } from '#lib/dock/fit.svelte.ts';
	import ReadFailure from '#lib/dock/ReadFailure.svelte';
	import type { Query } from '#lib/reads.svelte.ts';
	import FilterEditor from './FilterEditor.svelte';
	import { filterLabel, goneFilters, MAX_FILTERS, type Filterable } from './filters.ts';

	let {
		id,
		filters,
		others = [],
		columns,
		held,
		values,
		failed,
		onchange,
	}: {
		/** What its items are called in the panel's line. */
		id: string;
		filters: readonly RowFilter[];
		others?: readonly OtherChip[];
		/** The columns a filter may be made of, null while they are read. */
		columns: readonly Filterable[] | null;
		/** The names a filter may stand on, more than those one may be made of now; a filter on another is not used. */
		held: readonly string[] | null;
		values: (column: string) => Query<Distribution>;
		/** Why the columns could not be read, and how to ask again. With no fallback here: a prop that has one is read at
		 *  once, and the columns are to be read when the form opens or a filter names one. */
		failed?: { error: unknown; again: () => void } | null;
		onchange: (next: readonly RowFilter[]) => void;
	} = $props();

	const fit = useFit();
	/** The form, open on the filter being changed (`at`), or on a new one, of a column where one was chosen. */
	let editing = $state.raw<{
		at: number | null;
		start: RowFilter | { column: string } | null;
	} | null>(null);
	/** Open the form on a new filter of `column`. */
	export function filterBy(column: string): void {
		editing = { at: null, start: { column } };
	}

	/** No room for one more, which a range makes two of. */
	const full = $derived(filters.length + 2 > MAX_FILTERS);
	const gone = $derived(held === null ? [] : goneFilters(filters, held));
	const nameOf = (column: string): string =>
		columns?.find((c) => c.name === column)?.described ?? (column === TOPIC ? 'Topic' : column);

	interface Chip extends OtherChip {
		gone?: boolean;
		onedit?: (() => void) | undefined;
	}
	const chips = $derived<Chip[]>([
		...filters.map((filter, at): Chip => {
			const label = filterLabel(filter, nameOf(filter.column));
			const isGone = gone.includes(filter);
			const editable = !isGone && columns?.some((c) => c.name === filter.column);
			return {
				id: `${id}-filter-${at}`,
				label,
				title: isGone
					? `The table no longer has the column ${filter.column}: this filter is not used`
					: label,
				gone: isGone,
				clear: `Remove the filter ${label}`,
				onclear: () => onchange(filters.filter((_, i) => i !== at)),
				onedit: editable ? () => (editing = { at, start: filter }) : undefined,
			};
		}),
		...others.map((other) => ({ ...other, id: `${id}-${other.id}` })),
	]);
	/** The chips the line has no room for: past being cut, gone from it. */
	const folded = $derived(chips.filter((chip) => (fit?.stage(chip.id) ?? 0) >= 2));

	function apply(next: RowFilter[]): void {
		const at = editing?.at ?? null;
		editing = null;
		onchange(
			at === null ? [...filters, ...next] : filters.flatMap((f, i) => (i === at ? next : [f])),
		);
	}
</script>

<Popover.Root
	open={editing !== null}
	onOpenChange={(open) => (editing = open ? { at: null, start: null } : null)}
>
	<FitItem id="{id}-filters" steps="icon:3">
		<FitTip tip="Filter by a column">
			{#snippet control(props)}
				<Popover.Trigger
					{...props}
					class={buttonVariants({ variant: 'ghost', size: 'xs' })}
					aria-label={chips.length > 0 ? `Filters, ${chips.length} on` : 'Filters'}
				>
					<ListFilter /><span data-fit-word>Filters</span>
					{#if folded.length > 0}<span class="tabular-nums">· {chips.length}</span>{/if}
				</Popover.Trigger>
			{/snippet}
		</FitTip>
	</FitItem>
	<Popover.Content align="start" class="flex w-80 flex-col gap-3 p-3 text-xs" aria-label="Filters">
		{#if editing}
			{#if editing.at === null && folded.length > 0}
				<ul class="flex flex-col gap-1" aria-label="Filters on">
					{#each folded as chip (chip.id)}
						<li class="flex min-w-0 items-center gap-1">
							<span class="min-w-0 flex-1 truncate" title={chip.title ?? chip.label}
								>{chip.label}</span
							>
							<Button
								variant="ghost"
								size="icon-xs"
								class="hover:text-destructive shrink-0"
								aria-label={chip.clear}
								title={chip.clear}
								onclick={chip.onclear}><X /></Button
							>
						</li>
					{/each}
				</ul>
			{/if}
			{#if failed}
				<ReadFailure
					what="The columns could not be read."
					error={failed.error}
					onretry={failed.again}
				/>
			{:else if columns === null}
				<p class="text-muted-foreground" role="status">Reading the columns…</p>
			{:else if editing.at === null && full}
				<p class="text-muted-foreground">
					These are as many filters as can be met together: remove one to add another.
				</p>
			{:else}
				{#key editing}
					<FilterEditor {columns} start={editing.start} {values} onapply={apply} />
				{/key}
			{/if}
			{#if editing.at === null && filters.length > 1}
				<Button
					variant="ghost"
					size="xs"
					class="self-start"
					onclick={() => {
						editing = null;
						onchange([]);
					}}>Remove all filters</Button
				>
			{/if}
		{/if}
	</Popover.Content>
</Popover.Root>
{#each chips as chip (chip.id)}
	<FitItem id={chip.id} steps="truncate:5:72,more:7">
		<FilterChip
			label={chip.label}
			title={chip.title ?? chip.label}
			gone={chip.gone ?? false}
			clear={chip.clear}
			onclear={chip.onclear}
			onedit={chip.onedit}
		/>
	</FitItem>
{/each}
