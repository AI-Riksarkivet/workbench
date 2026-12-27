<script module lang="ts">
	/** What else narrows the panel: a selection listed, the words searched for. */
	export interface OtherChip {
		id: string;
		label: string;
		title?: string | undefined;
		/** The remove button's name: what it clears. */
		clear: string;
		onclear: () => void;
		/** What it waits to be asked for with, where it does. */
		act?: { label: string; name: string; run: () => void };
	}
</script>

<script lang="ts">
	/**
	 * A panel's Filters: the button a filter is added from, and each filter as a chip that is pressed to change it or
	 * removed, with whatever else narrows the panel as a chip beside them. One for every panel that lists or lights what a
	 * dataset's filters admit (Results and the Atlas, Rows and a set-up map): they show the same filters, and what one
	 * changes the others follow.
	 *
	 * A chip the line has no room for is listed in the button's popover, which the button counts. The focus goes from a chip
	 * removed to the next, from the form to the chip it changed, from an act to the chip it makes (`./chip-focus.svelte.ts`),
	 * and with none there to the button; in the panel's own window, where that is another than the page's.
	 */
	import { tick, untrack } from 'svelte';
	import { ListFilter, X } from '@lucide/svelte';
	import type { Distribution } from '@workbench/atlas';
	import type { RowFilter } from '@workbench/explorer-api/row-filters';
	import { Button, buttonVariants } from '@ui-kit/core/button';
	import * as Popover from '@ui-kit/core/popover';
	import FilterChip from '#lib/dock/FilterChip.svelte';
	import FitItem from '#lib/dock/FitItem.svelte';
	import FitTip from '#lib/dock/FitTip.svelte';
	import { useFit } from '#lib/dock/fit.svelte.ts';
	import ReadFailure from '#lib/dock/ReadFailure.svelte';
	import type { Query } from '#lib/reads.svelte.ts';
	import { chipFocus, isWaiting } from './chip-focus.svelte.ts';
	import FilterEditor from './FilterEditor.svelte';
	import { chipLabel, chipsOf, goneFilters, MAX_FILTERS, type Filterable } from './filters.ts';

	let {
		id,
		filters,
		others = [],
		columns,
		held,
		nameOf = (column) => column,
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
		/** What a column is called on the screen. */
		nameOf?: (column: string) => string;
		values: (column: string) => Query<Distribution>;
		/** Why the columns could not be read, and how to ask again. With no fallback here: a prop that has one is read at
		 *  once, and the columns are to be read when the form opens or a filter names one. */
		failed?: { error: unknown; again: () => void } | null;
		onchange: (next: readonly RowFilter[]) => void;
	} = $props();

	const fit = useFit();
	/** The form, open on the chip being changed (its filters), or on a new one, of a column where one was chosen. */
	let editing = $state.raw<{ chip: readonly RowFilter[]; column: string | null } | null>(null);
	/** Open the form on a new filter of `column`. */
	export function filterBy(column: string): void {
		editing = { chip: [], column };
	}

	/** No room for one more, which a range makes two of. */
	const full = $derived(filters.length + 2 > MAX_FILTERS);
	const gone = $derived(held === null ? [] : goneFilters(filters, held));

	interface Chip extends OtherChip {
		gone?: boolean;
		onedit?: (() => void) | undefined;
	}
	const filterChips = $derived(chipsOf(filters));
	const chips = $derived<Chip[]>([
		...filterChips.map((chip, at): Chip => {
			const column = chip[0]!.column;
			const name = nameOf(column);
			const label = chipLabel(chip, name);
			const isGone = gone.some((filter) => filter.column === column);
			const editable = !isGone && columns?.some((c) => c.name === column);
			return {
				id: `${id}-filter-${at}`,
				label,
				title: isGone
					? `The table no longer has the column ${column}: this filter is not used`
					: name === column
						? label
						: `${label} (the column ${column})`,
				gone: isGone,
				clear: `Remove the filter ${label}`,
				onclear: () => onchange(filters.filter((filter) => !chip.includes(filter))),
				onedit: editable ? () => (editing = { chip, column }) : undefined,
			};
		}),
		...others.map((other) => ({ ...other, id: `${id}-${other.id}` })),
	]);
	/** The chips the line has no room for: past being cut, gone from it. */
	const folded = $derived(chips.filter((chip) => (fit?.stage(chip.id) ?? 0) >= 2));

	let trigger = $state<HTMLElement | null>(null);
	/** Focus a button of the chip that stands at `at` in the line, else the Filters button. */
	async function focusChip(at: number, which: 'first' | 'last'): Promise<void> {
		await tick();
		const chip = chips[at];
		const line = trigger?.closest('[data-fit-id]')?.parentElement;
		const buttons =
			chip === undefined || folded.includes(chip)
				? []
				: [...(line?.querySelectorAll<HTMLElement>(`[data-fit-id="${chip.id}"] button`) ?? [])];
		(buttons.at(which === 'first' ? 0 : -1) ?? trigger)?.focus();
	}
	function remove(chip: Chip): void {
		const at = chips.indexOf(chip);
		chip.onclear();
		void focusChip(at, 'last');
	}
	/** Do what a chip waits to be asked for with: what it asks for takes its place. */
	function act(chip: Chip): void {
		const at = chips.indexOf(chip);
		if (editing !== null) {
			// Asked for in the form, which closes: the focus goes on from there.
			from = at;
			editing = null;
		}
		chip.act?.run();
		void focusChip(at, 'first');
	}
	$effect(() => {
		const { asked } = chipFocus;
		if (asked?.panel !== id || trigger === null) return;
		untrack(() => {
			chipFocus.asked = null;
			const others = filterChips.length;
			if (isWaiting(asked)) void focusChip(asked.made === 'filter' ? others - 1 : others, 'first');
		});
	});

	/** Where the focus goes once the form closed: the chip it was opened on, while there is one. */
	let from = -1;
	function edit(chip: Chip): void {
		from = chips.indexOf(chip);
		chip.onedit?.();
	}
	function closed(event: Event): void {
		event.preventDefault();
		void focusChip(from, 'first');
		from = -1;
	}

	/** Put `next` in force in the place of the chip changed and, where `instead`, of every other filter of the column. */
	function apply(next: readonly RowFilter[], instead: boolean): void {
		const chip = editing?.chip ?? [];
		const replaced = (filter: RowFilter): boolean =>
			chip.includes(filter) || (instead && filter.column === next[0]?.column);
		const at = filters.findIndex(replaced);
		const kept = filters.filter((filter) => !replaced(filter));
		const before = at < 0 ? kept.length : at;
		editing = null;
		onchange([...kept.slice(0, before), ...next, ...kept.slice(before)]);
	}
</script>

<Popover.Root
	open={editing !== null}
	onOpenChange={(open) => (editing = open ? { chip: [], column: null } : null)}
>
	<FitItem id="{id}-filters" steps="icon:3">
		<FitTip tip="Filter by a column">
			{#snippet control(props)}
				<Popover.Trigger
					{...props}
					bind:ref={trigger}
					class={buttonVariants({ variant: 'ghost', size: 'xs' })}
					aria-label={filterChips.length > 0 ? `Filters, ${filterChips.length} on` : 'Filters'}
				>
					<ListFilter /><span data-fit-word>Filters</span>
					{#if folded.length > 0 && filterChips.length > 0}
						<span class="tabular-nums">· {filterChips.length}</span>
					{/if}
				</Popover.Trigger>
			{/snippet}
		</FitTip>
	</FitItem>
	<Popover.Content
		align="start"
		class="flex w-80 flex-col gap-3 p-3 text-xs"
		aria-label="Filters"
		onOpenAutoFocus={(event) => event.preventDefault()}
		onCloseAutoFocus={closed}
	>
		{#if editing}
			{@const adding = editing.chip.length === 0}
			{#if adding && folded.length > 0}
				<ul class="flex flex-col gap-1" aria-label="Filters on">
					{#each folded as chip (chip.id)}
						<li class="flex min-w-0 items-center gap-1">
							<span class="min-w-0 flex-1 truncate" title={chip.title ?? chip.label}
								>{chip.label}</span
							>
							{#if chip.act}
								<Button
									variant="ghost"
									size="xs"
									aria-label={chip.act.name}
									onclick={() => act(chip)}>{chip.act.label}</Button
								>
							{/if}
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
			{:else if adding && full}
				<p class="text-muted-foreground">
					These are as many filters as can be met together: remove one to add another.
				</p>
			{:else}
				{#key editing}
					<FilterEditor
						{columns}
						chip={editing.chip}
						column={editing.column}
						on={filters.filter((filter) => !editing?.chip.includes(filter))}
						{nameOf}
						{values}
						onapply={apply}
					/>
				{/key}
			{/if}
			{#if adding && filterChips.length > 1}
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
			onclear={() => remove(chip)}
			onedit={chip.onedit && (() => edit(chip))}
			act={chip.act && { ...chip.act, run: () => act(chip) }}
		/>
	</FitItem>
{/each}
