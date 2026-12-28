<script lang="ts" module>
	/** One column to pick: its name, what it is called where that is another, its kind, which its mark is told by, the type
	 *  it is said to hold, and why it comes first, where it does. */
	export interface ColumnOption {
		name: string;
		label?: string | undefined;
		kind: string;
		arrow_type: string;
		reason?: string;
	}
</script>

<script lang="ts">
	/**
	 * Picks one of a table's columns: the design system's combobox, its trigger the column with its kind's mark, its list
	 * the columns with a reason first (a suggestion's, or that the dataset's description names them), then the rest, found by
	 * typing. A column called something else than its name has that as its tooltip, and is found by both.
	 */
	import * as Combobox from '@ui-kit/core/combobox';
	import { Check } from '@lucide/svelte';
	import { columnType } from '#lib/schema/words.ts';
	import { kindIcon } from './column-icons.ts';

	let {
		value,
		options,
		label,
		placeholder = 'Choose a column…',
		none,
		reasoned = 'Suggested',
		onpick,
	}: {
		/** The column picked, '' for none. */
		value: string;
		options: readonly ColumnOption[];
		/** What the column is picked for: the trigger's name, before the column it shows. */
		label: string;
		placeholder?: string;
		/** The row that picks no column, where that is a choice. */
		none?: string;
		/** The heading over the columns that carry a reason. */
		reasoned?: string;
		onpick: (name: string) => void;
	} = $props();

	let open = $state(false);
	const suggested = $derived(options.filter((o) => o.reason !== undefined));
	const other = $derived(options.filter((o) => o.reason === undefined));
	const picked = $derived(options.find((o) => o.name === value) ?? null);
	/** What the trigger says: the column, or that none is picked. */
	const called = $derived(picked?.label ?? value);
	const Mark = $derived(picked ? kindIcon(picked.kind) : null);

	function pick(name: string): void {
		open = false;
		onpick(name);
	}
</script>

{#snippet row(option: ColumnOption)}
	{@const Icon = kindIcon(option.kind)}
	<Combobox.Item
		value={option.name}
		keywords={option.label ?? ''}
		title={option.label === undefined ? undefined : option.name}
		onSelect={() => pick(option.name)}
	>
		<Icon class="text-muted-foreground" aria-hidden="true" />
		<span class={['truncate', option.label === undefined && 'font-mono']}
			>{option.label ?? option.name}</span
		>
		<span class="text-muted-foreground ms-auto shrink-0 pl-3 text-xs"
			>{option.reason ?? columnType(option)}</span
		>
		{#if option.name === value}<Check aria-label="picked" />{/if}
	</Combobox.Item>
{/snippet}

<Combobox.Root bind:open>
	<Combobox.Trigger
		size="sm"
		aria-label="{label}: {called || (none ?? 'none picked')}"
		title={picked?.label === undefined ? undefined : value}
		disabled={options.length === 0}
	>
		<span class="flex min-w-0 items-center gap-1.5">
			{#if Mark}<Mark class="text-muted-foreground" aria-hidden="true" />{/if}
			<span
				class={[
					'truncate text-xs',
					!value ? 'text-muted-foreground' : picked?.label === undefined && 'font-mono',
				]}>{called || (none ?? placeholder)}</span
			>
		</span>
	</Combobox.Trigger>
	<Combobox.Content size="sm" label="Find a column" noun={{ one: 'column', other: 'columns' }}>
		<Combobox.Input placeholder="Find a column…" />
		<Combobox.Empty />
		<Combobox.List aria-label="Columns">
			{#if none}
				<Combobox.Item value={none} onSelect={() => pick('')}>
					<span class="text-muted-foreground">{none}</span>
					{#if value === ''}<Check class="ms-auto" aria-label="picked" />{/if}
				</Combobox.Item>
			{/if}
			{#if suggested.length > 0}
				<Combobox.Group heading={reasoned}>
					{#each suggested as option (option.name)}{@render row(option)}{/each}
				</Combobox.Group>
			{/if}
			{#if other.length > 0}
				<Combobox.Group heading={suggested.length > 0 ? 'Other columns' : 'Columns'}>
					{#each other as option (option.name)}{@render row(option)}{/each}
				</Combobox.Group>
			{/if}
		</Combobox.List>
	</Combobox.Content>
</Combobox.Root>
