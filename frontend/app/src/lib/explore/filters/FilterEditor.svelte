<script lang="ts">
	/**
	 * One filter being made or changed: a column that takes one, an operator its type offers (the viewer's answer) and a
	 * value typed in a field of its kind, or, where a column is one a range may be asked of, from one value to another. What
	 * a column of few values holds is listed, with how many rows hold each, to be picked at once. A second filter of a column
	 * takes the first one's place, unless a row can meet both and the reader keeps them. Nothing is asked until a filter is
	 * applied; what the column cannot hold the viewer refuses, and the filter is let go of with why.
	 */
	import { untrack } from 'svelte';
	import type { Attachment } from 'svelte/attachments';
	import type { Distribution } from '@workbench/atlas';
	import type { FilterOperator, RowFilter } from '@workbench/explorer-api/row-filters';
	import { Button } from '@ui-kit/core/button';
	import { Input } from '@ui-kit/core/input';
	import { Select } from '@ui-kit/core/select';
	import { columnType } from '#lib/schema/words.ts';
	import ColumnPicker from '#lib/plain/ColumnPicker.svelte';
	import type { Query } from '#lib/reads.svelte.ts';
	import {
		chipLabel,
		chipsOf,
		hasValues,
		nothingMeets,
		operatorWords,
		rangeFilters,
		rangeOf,
		takesRange,
		takesValue,
		valueInput,
		valueShown,
		valuesOf,
		type Filterable,
	} from './filters.ts';

	let {
		columns,
		chip,
		column: opened,
		on,
		nameOf,
		values,
		onapply,
	}: {
		columns: readonly Filterable[];
		/** The filters being changed, one or the two ends of a range; none for a new one. */
		chip: readonly RowFilter[];
		/** The column the form opens on; null for none. */
		column: string | null;
		/** The other filters in force. */
		on: readonly RowFilter[];
		nameOf: (column: string) => string;
		/** Reads what a column holds. */
		values: (column: string) => Query<Distribution>;
		/** A filter, or the two ends of a range, and whether it takes the place of the column's others. */
		onapply: (filters: readonly RowFilter[], instead: boolean) => void;
	} = $props();

	const RANGE = 'between';
	const id = $props.id();
	const offered = $derived(columns.filter((c) => c.operators.length > 0));
	const options = $derived(
		offered.map((column) => ({
			name: column.name,
			label: column.label,
			kind: column.kind,
			arrow_type: column.arrow_type,
			...(column.described && { reason: columnType(column) }),
		})),
	);

	// The form edits its own copy of what it opened on; it is made afresh each time it opens.
	const start = untrack(() => {
		const range = rangeOf(chip);
		const ranged = range !== null && columns.some((c) => c.name === opened && takesRange(c));
		const [first] = chip;
		return {
			name: opened ?? '',
			asked: ranged ? RANGE : (first?.op ?? null),
			value: ranged ? range.low : (first?.value ?? ''),
			high: ranged ? range.high : '',
		};
	});
	let name = $state(start.name);
	/** The condition the reader chose; null while they chose none, and the column's own is asked. */
	let asked = $state<string | null>(start.asked);
	let value = $state(start.value);
	/** A range's upper end; `value` is its lower. */
	let high = $state(start.high);

	const column = $derived(columns.find((c) => c.name === name) ?? null);
	/** What the column holds: read as it is chosen, and a help alone, so one that cannot be read says nothing. */
	const spread = $derived(column !== null && hasValues(column) ? values(column.name) : null);
	const listed = $derived(spread?.current ? valuesOf(spread.current) : []);
	const partly = $derived(
		spread?.current && spread.current.read < spread.current.rows ? spread.current : null,
	);
	/** What a column is asked at first: which of its values where they are listed, a range where it takes one. */
	const op = $derived.by((): string => {
		if (column === null) return '';
		if (asked !== null) return asked;
		if (listed.length > 0) return 'eq';
		return takesRange(column) ? RANGE : (column.operators[0] ?? '');
	});
	const ranged = $derived(op === RANGE && column !== null && takesRange(column));
	const operator = $derived(
		(column?.operators.find((o) => o === op) ?? null) as FilterOperator | null,
	);
	const needsValue = $derived(operator !== null && takesValue(operator));
	/** The field of the value the form opened on stays the one it was opened in while it is typed over. */
	const field = $derived(
		column
			? valueInput(column.kind, start.name === column.name ? start.value : '')
			: { type: 'text' },
	);
	/** What a value is typed in, where the column's kind alone does not say. */
	const unit = $derived(
		column?.kind === 'duration'
			? ' (seconds)'
			: column?.kind === 'timestamp' && column.arrow_type.includes('tz=')
				? ' (UTC)'
				: '',
	);
	const isList = $derived(/^(large_)?list</.test(column?.arrow_type ?? ''));
	/** What is asked as the form stands, none while it lacks something: an empty text is a value a text column holds, any
	 *  other kind needs one. */
	const next = $derived.by((): RowFilter[] => {
		if (ranged) return rangeFilters(name, value, high);
		if (operator === null) return [];
		if (!needsValue) return [{ column: name, op: operator }];
		const typed = value !== '' || (column?.kind === 'text' && operator !== 'contains');
		return typed ? [{ column: name, op: operator, value }] : [];
	});
	/** The column's other filters, which a new one replaces unless the reader keeps them. */
	const others = $derived(on.filter((filter) => filter.column === name));
	const empty = $derived(column !== null && nothingMeets(next, column));
	/** Whether a row can meet this filter and the others too: two values of one column no row holds. */
	const both = $derived(
		column !== null &&
			next.length > 0 &&
			![...others, ...next].some((filter) => filter.op === 'eq') &&
			!nothingMeets([...others, ...next], column),
	);

	/** Whether this one is to take their place: a new one unless it is kept beside them, a changed one where it cannot be. */
	const instead = $derived(others.length > 0 && (chip.length === 0 || !both));

	const end = (of: number | null | undefined): string | undefined =>
		of === null || of === undefined ? undefined : String(Number(of.toPrecision(6)));

	function choose(picked: string): void {
		const now = columns.find((c) => c.name === picked);
		if (now?.kind !== column?.kind) {
			[value, high, asked] = ['', '', null];
		}
		if (asked !== RANGE && !now?.operators.includes(asked as FilterOperator)) asked = null;
		name = picked;
	}

	function apply(event: SubmitEvent): void {
		event.preventDefault();
		if (next.length > 0 && !empty) onapply(next, instead);
	}

	/** The form opens with the focus on its first field, in whichever window it is drawn. */
	const focusFirst: Attachment<HTMLFormElement> = (form) =>
		form.querySelector<HTMLElement>('button, input')?.focus();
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

<form
	class="flex flex-col gap-3"
	aria-label="Filter by a column"
	onsubmit={apply}
	{@attach focusFirst}
>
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
					bind:value={() => op, (picked) => (asked = picked)}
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
									onapply(
										[{ column: name, op: operator === 'ne' ? 'ne' : 'eq', value: held }],
										operator !== 'ne',
									)}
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
	{#if empty}
		<p class="text-destructive text-xs" role="status">Nothing can match: From is more than To.</p>
	{:else if instead}
		<p class="text-muted-foreground text-xs">
			On already: {chipsOf(others)
				.map((other) => chipLabel(other, nameOf(name)))
				.join(', ')}.
		</p>
	{/if}
	<div class="flex justify-end gap-2">
		{#if instead && both}
			<Button variant="ghost" size="sm" onclick={() => onapply(next, false)}>Keep both</Button>
		{/if}
		<Button type="submit" size="sm" disabled={next.length === 0 || empty}>
			{instead ? 'Replace' : chip.length > 0 ? 'Change filter' : 'Add filter'}
		</Button>
	</div>
</form>
