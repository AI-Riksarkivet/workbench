<script lang="ts">
	// A section that opens and closes under its name: the canvas's side panel's, a line over each, unless its holder draws
	// it otherwise (`class`).
	import type { Snippet } from 'svelte';
	import { ChevronRight } from '@lucide/svelte';
	import * as Collapsible from '@ui-kit/core/collapsible';

	let {
		title,
		open = $bindable(false),
		class: className = 'border-border border-t',
		children,
		...rest
	}: {
		title: string;
		open?: boolean;
		class?: string;
		children: Snippet;
		'data-testid'?: string;
	} = $props();
</script>

<Collapsible.Root bind:open>
	{#snippet child({ props })}
		<section {...props} {...rest} class={className}>
			<Collapsible.Trigger
				class="hover:bg-accent/70 focus-visible:ring-ring flex h-9 w-full items-center gap-2 px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset"
			>
				<ChevronRight
					class={[
						'text-muted-foreground size-3.5 transition-transform duration-(--duration-fast) motion-reduce:transition-none',
						open && 'rotate-90',
					]}
					aria-hidden="true"
				/>
				{title}
			</Collapsible.Trigger>
			<Collapsible.Content>{@render children()}</Collapsible.Content>
		</section>
	{/snippet}
</Collapsible.Root>
