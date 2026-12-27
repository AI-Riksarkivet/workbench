<script lang="ts">
	/**
	 * One filter being made or changed: a column that takes one, an operator its type offers (the viewer's answer) and a
	 * value typed in a field of its kind, or, where a column is one a range may be asked of, from one value to another. What
	 * a column of few values holds is listed, with how many rows hold each, to be picked at once. Nothing is asked until a
	 * filter is applied; what the column cannot hold the viewer refuses by name, in the panel.
	 */
	import type { Distribution } from '@workbench/atlas';
	import type { FilterOperator, RowFilter } from '@workbench/explorer-api/row-filters';
	import { Button } from '@ui-kit/core/button';
	import { Input } from '@ui-kit/core/input';
	import { Select } from '@ui-kit/core/select';
	import ColumnPicker from '#lib/plain/ColumnPicker.svelte';
	import type { Query } from '#lib/reads.svelte.ts';
	import {
		hasValues,
		operatorWords,
		rangeFilters,
		takesRange,
		takesValue,
		valueInput,
		valueShown,
		valuesOf,
		type Filterable,
	} from './filters.ts';

	let {
		columns,
		start,
		values,
		onapply,
	}: {
		columns: readonly Filterable[];
		/** What the form opens on: the filter being changed, or the column a new one is of; null for none. */
		start: RowFilter | { column: string } | null;
		/** Reads what a column holds. */
		values: (column: string) => Query<Distribution>;
		/** A filter, or the two ends of a range. */
		onapply: (filters: RowFilter[]) => void;
	} = $props();

	const RANGE = 'between';
	const id = $props.id();
	const offered = $derived(columns.filter((c) => c.operators.length > 0));
	const options = $derived(
		offered.map(({ name, kind, described }) => ({ name, kind, reason: described })),
	);
	/** What a column is asked at first: a range where it takes one. */
	function first(name: string): string {
		const column = columns.find((c) => c.name === name);
		return column === undefined ? '' : takesRange(column) ? RANGE : (column.operators[0] ?? '');
	}

	// The form edits its own copy of what it opened on; it is made afresh each time it opens.
	// svelte-ignore state_referenced_locally
	let name = $state(start?.column ?? '');
	// svelte-ignore state_referenced_locally
	let op = $state<string>(start && 'op' in start ? start.op : first(name));
	// svelte-ignore state_referenced_locally
	let value = $state(start && 'op' in start ? (start.value ?? '') : '');
	/** A range's upper end; `value` is its lower. */
	let high = $state('');

	const column = $derived(columns.find((c) => c.name === name) ?? null);
	const ranged = $derived(op === RANGE && column !== null && takesRange(column));
	const operator = $derived(
		(column?.operators.find((o) => o === op) ?? null) as FilterOperator | null,
	);
	const needsValue = $derived(operator !== null && takesValue(operator));
	/** The value the form opened on, whose field stays the one it was opened in while it is typed over. */
	const opened = $derived(
		start && 'value' in start && start.column === column?.name ? (start.value ?? '') : '',
	);
	const field = $derived(column ? valueInput(column.kind, opened) : { type: 'text' });
	/** What a value is typed in, where the column's kind alone does not say. */
	const unit = $derived(
		column?.kind === 'duration'
			? ' (seconds)'
			: column?.kind === 'timestamp' && column.arrow_type.includes('tz=')
				? ' (UTC)'
				: '',
	);
	const isList = $derived(/^(large_)?list</.test(column?.arrow_type ?? ''));
	/** An empty text is a value a text column holds; any other kind needs one. */
	const ready = $derived(
		ranged
			? value !== '' || high !== ''
			: operator !== null &&
					(!needsValue || value !== '' || (column?.kind === 'text' && operator !== 'contains')),
	);

	/** What the column holds: read as it is chosen, and a help alone, so one that cannot be read says nothing. */
	const spread = $derived(column !== null && hasValues(column) ? values(column.name) : null);
	const listed = $derived(spread?.current ? valuesOf(spread.current) : []);
	const partly = $derived(
		spread?.current && spread.current.read < spread.current.rows ? spread.current : null,
	);
	const end = (of: number | null | undefined): string | undefined =>
		of === null || of === undefined ? undefined : String(Number(of.toPrecision(6)));

	function choose(next: string): void {
		const kind = column?.kind;
		name = next;
		const now = columns.find((c) => c.name === next);
		if (now?.kind !== kind) [value, high] = ['', ''];
		if (now?.kind !== kind || !now?.operators.includes(op as FilterOperator)) op = first(next);
	}

	function apply(event: SubmitEvent): void {
		event.preventDefault();
		if (!ready) return;
		if (ranged) onapply(rangeFilters(name, value, high));
		else if (operator !== null)
			onapply([
				needsValue ? { column: name, op: operator, value } : { column: name, op: operator },
			]);
	}
</script>

{#snippet typed(label: string, of: 'value' | 'high', placeholder?: string)}
	{#if column}
		<div class="flex min-w-0 flex-col gap-1">
			<label class="text-muted-foreground text-xs" for="{id}-{of}">{label}{unit}</label>
			<Input
				id="{id}-{of}"
				type={field.type as 'text'}
				step={field.step}
				maxlength={500}
				autocomplete="off"
				{placeholder}
				value={valueShown(column.kind, of === 'value' ? value : high)}
				oninput={(e) => {
					if (of === 'value') value = e.currentTarget.value;
					else high = e.currentTarget.value;
				}}
			/>
		</div>
	{/if}
{/snippet}

<form class="flex flex-col gap-3" aria-label="Filter by a column" onsubmit={apply}>
	<div class="flex flex-col gap-1">
		<span class="text-muted-foreground text-xs">Column</span>
		<ColumnPicker label="Column" value={name} {options} reasoned="Described" onpick={choose} />
	</div>
	{#if column && (operator || ranged)}
		<div class="grid grid-cols-2 gap-2">
			<div
				class={['flex flex-col gap-1 [&_button]:w-full', (ranged || !needsValue) && 'col-span-2']}
			>
				<label class="text-muted-foreground text-xs" for="{id}-op">Condition</label>
				<Select
					id="{id}-op"
					bind:value={op}
					options={[
						...(takesRange(column) ? [{ value: RANGE, label: 'is between' }] : []),
						...column.operators.map((o) => ({
							value: o as string,
							label: operatorWords(o, column.kind),
						})),
					]}
				/>
			</div>
			{#if ranged}
				{@render typed('From', 'value', end(spread?.current?.least))}
				{@render typed('To', 'high', end(spread?.current?.greatest))}
			{:else if needsValue}
				{@render typed('Value', 'value')}
			{/if}
		</div>
		{#if operator === 'contains' && isList}
			<p class="text-muted-foreground text-xs">One whole item of the list, as it is written.</p>
		{:else if (column.kind === 'text' || column.kind === 'json') && needsValue}
			<p class="text-muted-foreground text-xs">Capital and small letters are told apart.</p>
		{:else if operator === 'ne'}
			<p class="text-muted-foreground text-xs">Rows holding nothing here are kept.</p>
		{/if}
		{#if listed.length > 0 && needsValue}
			<div class="flex flex-col gap-1">
				<span class="text-muted-foreground text-xs" id="{id}-values"
					>{partly
						? `Values in ${partly.read.toLocaleString()} of ${partly.rows.toLocaleString()} rows`
						: 'Values'}</span
				>
				<ul class="-mx-1 max-h-44 overflow-y-auto" aria-labelledby="{id}-values">
					{#each listed as { value: held, count } (held)}
						<li>
							<button
								type="button"
								class="hover:bg-accent focus-visible:ring-ring flex w-full items-center gap-3 rounded-sm px-1 py-0.5 text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset"
								onclick={() =>
									onapply([{ column: name, op: operator === 'ne' ? 'ne' : 'eq', value: held }])}
							>
								<span class="min-w-0 flex-1 truncate" title={held}
									>{held === '' ? '(empty)' : held}</span
								>
								<span class="text-muted-foreground shrink-0 tabular-nums"
									>{count.toLocaleString()}</span
								>
							</button>
						</li>
					{/each}
				</ul>
			</div>
		{/if}
	{/if}
	<Button type="submit" size="sm" class="self-end" disabled={!ready}>
		{start && 'op' in start ? 'Change filter' : 'Add filter'}
	</Button>
</form>
