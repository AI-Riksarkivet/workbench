<script lang="ts">
	/**
	 * A panel's Help, in its toolbar's More: what its drawing means and what each gesture on it does, asked for and never
	 * a line that stays on the panel. `title` heads it and names it.
	 */
	import { HelpCircle } from '@lucide/svelte';
	import { buttonVariants } from '@ui-kit/core/button';
	import * as Popover from '@ui-kit/core/popover';

	let { title, items }: { title: string; items: readonly string[] } = $props();
</script>

<Popover.Root>
	<Popover.Trigger class={buttonVariants({ variant: 'ghost', size: 'xs' })}>
		<HelpCircle /> Help
	</Popover.Trigger>
	<Popover.Content class="w-72 p-3 text-xs" aria-label={title}>
		<p class="text-foreground mb-1.5 font-medium">{title}</p>
		<ul class="text-muted-foreground list-disc space-y-0.5 pl-4">
			{#each items as item (item)}
				<li>{item}</li>
			{/each}
		</ul>
	</Popover.Content>
</Popover.Root>
