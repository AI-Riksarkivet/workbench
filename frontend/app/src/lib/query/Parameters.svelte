<script lang="ts">
	/**
	 * The values a query waits for, a field for each of its `$names` in the order it says them: what kind of value it is,
	 * which the query itself tells where it compares it with a column, and the value. A value goes beside the text and never
	 * into it, so what is typed is never read as part of the query.
	 */
	import { Input } from '@ui-kit/core/input';
	import { Select } from '@ui-kit/core/select';
	import type { Given } from '#lib/api/query.api.ts';
	import NodeName from './NodeName.svelte';
	import type { QueryConsole } from './query.svelte.ts';

	let {
		q,
		refused,
		onrun,
	}: {
		q: QueryConsole;
		/** The value a run was refused for, and the id of what says so. */
		refused: { name: string; says: string } | null;
		onrun: () => void;
	} = $props();

	const TYPES: { value: Given['type']; label: string }[] = [
		{ value: 'text', label: 'Text' },
		{ value: 'integer', label: 'Whole number' },
		{ value: 'number', label: 'Number' },
		{ value: 'boolean', label: 'True or false' },
	];
	const EITHER = [
		{ value: 'true', label: 'True' },
		{ value: 'false', label: 'False' },
	];
	const typeOf = (value: string): Given['type'] =>
		TYPES.find((type) => type.value === value)?.value ?? 'text';

	let fields = $state<HTMLElement | null>(null);
	/** Hand the focus to the field of the value `name` waits for. */
	export function focus(name: string): void {
		fields?.querySelector<HTMLElement>(`[data-value-of="${name}"] :is(input, button)`)?.focus();
	}
</script>

<div
	bind:this={fields}
	role="group"
	aria-label="Values the query waits for"
	class="cut-lines max-h-40 overflow-y-auto"
>
	<div class="flex flex-col gap-1.5 px-3 py-2">
		{#each q.waits as { name, type, value, node } (name.toLowerCase())}
			{@const lacks = refused?.name === name ? refused.says : undefined}
			<div class="grid grid-cols-[minmax(3rem,8rem)_8rem_minmax(0,1fr)] items-center gap-2">
				<code
					class="bg-primary/15 justify-self-start truncate rounded-xs px-1 text-xs"
					title="${name}">${name}</code
				>
				<Select
					size="xs"
					options={TYPES}
					value={type}
					onValueChange={(chosen) => q.give(name, { type: typeOf(chosen) })}
					ariaLabel="Kind of ${name}"
				/>
				<div class="min-w-0" data-value-of={name}>
					{#if type === 'boolean'}
						<Select
							size="xs"
							options={EITHER}
							{value}
							onValueChange={(chosen) => q.give(name, { value: chosen })}
							placeholder="True or false…"
							ariaLabel="Value of ${name}"
						/>
					{:else if node !== null}
						<NodeName
							dataset={q.dataset}
							{node}
							{name}
							{value}
							{lacks}
							ongive={(given) => q.give(name, { value: given })}
						/>
					{:else}
						<Input
							size="xs"
							bind:value={() => value, (typed) => q.give(name, { value: String(typed ?? '') })}
							inputmode={type === 'text' ? 'text' : 'decimal'}
							autocomplete="off"
							spellcheck={false}
							aria-label="Value of ${name}"
							aria-invalid={lacks !== undefined || undefined}
							aria-describedby={lacks}
							onkeydown={(event) => {
								if (event.key !== 'Enter' || event.isComposing) return;
								event.preventDefault();
								onrun();
							}}
						/>
					{/if}
				</div>
			</div>
		{/each}
	</div>
</div>
