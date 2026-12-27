<script lang="ts" module>
	/** One column to pick: its name and kind, and why it comes first, where it does. */
	export interface ColumnOption {
		name: string;
		kind: string;
		reason?: string;
	}
</script>

<script lang="ts">
	/**
	 * Picks one of a table's columns: the design system's combobox, its trigger the column with its kind's mark, its list
	 * the columns with a reason first (a suggestion's, or what the dataset's description calls them), each with it, then the
	 * rest with their kinds, found by typing.
	 */
	import * as Combobox from '@ui-kit/core/combobox';
	import { Check } from '@lucide/svelte';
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
	const Mark = $derived(picked ? kindIcon(picked.kind) : null);

	function pick(name: string): void {
		open = false;
		onpick(name);
	}
</script>

{#snippet row(option: ColumnOption)}
	{@const Icon = kindIcon(option.kind)}
	<Combobox.Item value={option.name} onSelect={() => pick(option.name)}>
		<Icon class="text-muted-foreground" aria-hidden="true" />
		<span class="truncate font-mono">{option.name}</span>
		<span class="text-muted-foreground ms-auto shrink-0 pl-3 text-xs"
			>{option.reason ?? option.kind}</span
		>
		{#if option.name === value}<Check aria-label="picked" />{/if}
	</Combobox.Item>
{/snippet}

<Combobox.Root bind:open>
	<Combobox.Trigger
		size="sm"
		aria-label="{label}: {value || (none ?? 'none picked')}"
		disabled={options.length === 0}
	>
		<span class="flex min-w-0 items-center gap-1.5">
			{#if Mark}<Mark class="text-muted-foreground" aria-hidden="true" />{/if}
			<span class={['truncate text-xs', value ? 'font-mono' : 'text-muted-foreground']}
				>{value || (none ?? placeholder)}</span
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
