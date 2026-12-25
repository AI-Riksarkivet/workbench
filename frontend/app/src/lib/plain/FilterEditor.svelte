<script lang="ts">
	/**
	 * One filter being made or changed: a column that takes one, an operator its type offers (`ColumnView.operators`, the
	 * viewer's answer) and a value typed in a field of its kind. Nothing is asked until it is applied; what the column
	 * cannot hold the viewer refuses by name, in the panel.
	 */
	import { Button } from '@ui-kit/core/button';
	import { Input } from '@ui-kit/core/input';
	import { Select } from '@ui-kit/core/select';
	import type { ColumnView } from '#lib/api/datasets.api.ts';
	import type { FilterOperator, RowFilter } from '#lib/api/row-filters.ts';
	import ColumnPicker from './ColumnPicker.svelte';
	import { operatorWords, takesValue, valueInput, valueShown } from './filters.ts';

	let {
		columns,
		start,
		onapply,
	}: {
		columns: readonly ColumnView[];
		/** What the form opens on: the filter being changed, or the column a new one is of; null for none. */
		start: RowFilter | { column: string } | null;
		onapply: (filter: RowFilter) => void;
	} = $props();

	const id = $props.id();
	const offered = $derived(columns.filter((c) => c.operators.length > 0));
	const first = (name: string): FilterOperator | '' =>
		columns.find((c) => c.name === name)?.operators[0] ?? '';

	// The form edits its own copy of what it opened on; it is made afresh each time it opens.
	// svelte-ignore state_referenced_locally
	let name = $state(start?.column ?? '');
	// svelte-ignore state_referenced_locally
	let op = $state<string>(start && 'op' in start ? start.op : first(name));
	// svelte-ignore state_referenced_locally
	let value = $state(start && 'op' in start ? (start.value ?? '') : '');

	const column = $derived(columns.find((c) => c.name === name) ?? null);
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
		operator !== null &&
			(!needsValue || value !== '' || (column?.kind === 'text' && operator !== 'contains')),
	);

	function choose(next: string): void {
		const kind = column?.kind;
		name = next;
		const now = columns.find((c) => c.name === next);
		if (!now?.operators.includes(op as FilterOperator)) op = first(next);
		if (now?.kind !== kind) value = '';
	}

	function apply(event: SubmitEvent): void {
		event.preventDefault();
		if (!ready || operator === null) return;
		onapply(needsValue ? { column: name, op: operator, value } : { column: name, op: operator });
	}
</script>

<form class="flex flex-col gap-3" aria-label="Filter the rows" onsubmit={apply}>
	<div class="flex flex-col gap-1">
		<span class="text-muted-foreground text-xs">Column</span>
		<ColumnPicker label="Column" value={name} options={offered} onpick={choose} />
	</div>
	{#if column && operator}
		<div class="grid grid-cols-2 gap-2">
			<div class={['flex flex-col gap-1 [&_button]:w-full', !needsValue && 'col-span-2']}>
				<label class="text-muted-foreground text-xs" for="{id}-op">Condition</label>
				<Select
					id="{id}-op"
					bind:value={op}
					options={column.operators.map((o) => ({
						value: o,
						label: operatorWords(o, column.kind),
					}))}
				/>
			</div>
			{#if needsValue}
				<div class="flex min-w-0 flex-col gap-1">
					<label class="text-muted-foreground text-xs" for="{id}-value">Value{unit}</label>
					<Input
						id="{id}-value"
						type={field.type as 'text'}
						step={field.step}
						maxlength={500}
						autocomplete="off"
						value={valueShown(column.kind, value)}
						oninput={(e) => (value = e.currentTarget.value)}
					/>
				</div>
			{/if}
		</div>
		{#if operator === 'contains' && isList}
			<p class="text-muted-foreground text-xs">One whole item of the list, as it is written.</p>
		{:else if (column.kind === 'text' || column.kind === 'json') && needsValue}
			<p class="text-muted-foreground text-xs">Capital and small letters are told apart.</p>
		{:else if operator === 'ne'}
			<p class="text-muted-foreground text-xs">Rows holding nothing here are kept.</p>
		{/if}
	{/if}
	<Button type="submit" size="sm" class="self-end" disabled={!ready}>
		{start && 'op' in start ? 'Change filter' : 'Add filter'}
	</Button>
</form>
