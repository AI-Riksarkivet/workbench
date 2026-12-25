<script lang="ts">
	/**
	 * Which columns a table shows, behind one "Columns" button, so the chooser takes no row of the
	 * panel. Each column is a toggle button (`aria-pressed`); `children` adds a setting below them.
	 */
	import type { Snippet } from 'svelte';
	import { Columns3 } from '@lucide/svelte';
	import * as Popover from '@ui-kit/core/popover';
	import { Button, buttonVariants } from '@ui-kit/core';
	import FitTip from '#lib/dock/FitTip.svelte';

	type Props = {
		columns: readonly { key: string; label: string }[];
		shown: readonly string[];
		ontoggle: (key: string) => void;
		children?: Snippet;
	};
	let { columns, shown, ontoggle, children }: Props = $props();
	/** A table of no column shows nothing of its rows, so the last one stays. */
	const last = $derived(columns.filter(({ key }) => shown.includes(key)).length === 1);
</script>

<Popover.Root>
	<FitTip tip="Choose the table's columns">
		{#snippet control(props)}
			<Popover.Trigger
				{...props}
				class={buttonVariants({ variant: 'ghost', size: 'xs' })}
				aria-label="Columns"
			>
				<Columns3 />
				<span data-fit-word>Columns</span>
			</Popover.Trigger>
		{/snippet}
	</FitTip>
	<Popover.Content class="flex w-64 flex-col gap-2 p-2 text-xs">
		<div class="flex flex-wrap gap-1" role="group" aria-label="Columns shown">
			{#each columns as c (c.key)}
				{@const on = shown.includes(c.key)}
				{@const stays = on && last}
				<Button
					variant={on ? 'secondary' : 'ghost'}
					size="xs"
					class={on ? '' : 'text-muted-foreground'}
					aria-pressed={on}
					aria-disabled={stays || undefined}
					title={stays ? 'A table shows at least one column' : undefined}
					onclick={() => {
						if (!stays) ontoggle(c.key);
					}}
				>
					{c.label}
				</Button>
			{/each}
		</div>
		{@render children?.()}
	</Popover.Content>
</Popover.Root>
