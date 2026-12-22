<script lang="ts">
	/** Opens a table's rows: one icon, named for the table, its tooltip saying where they open. */
	import { ArrowUpRight } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import * as Tooltip from '@ui-kit/core/tooltip';

	let { table, opens, onopen }: { table: string; opens: string; onopen: () => void } = $props();
</script>

<Tooltip.Root>
	<Tooltip.Trigger>
		{#snippet child({ props })}
			<Button
				{...props}
				variant="ghost"
				size="icon-xs"
				class="size-5 shrink-0"
				aria-label="Open rows of {table}"
				data-opens={table}
				onclick={onopen}><ArrowUpRight /></Button
			>
		{/snippet}
	</Tooltip.Trigger>
	<Tooltip.Content class="text-xs">{opens}</Tooltip.Content>
</Tooltip.Root>
