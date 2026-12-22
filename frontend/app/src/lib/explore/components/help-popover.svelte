<script lang="ts">
	// The Results panel's Help, in its More menu: what the chosen mode does, and examples that are one click from the
	// search box, kept beside the box they fill rather than on a page of prose about how search works.
	import { Popover } from 'bits-ui';
	import { HelpCircle, Image as ImageIcon } from '@lucide/svelte';
	import { buttonVariants } from '@ui-kit/core';
	import AllShortcuts from '#lib/shell/all-shortcuts.svelte';

	type Example = { label: string; example: string; explain: string };
	type Props = {
		examples: Record<string, Example>;
		/** What the chosen mode does, in a sentence. */
		summary: string;
		/** Called when the user clicks an example row — fires (key, example). */
		onpick?: (key: string, example: string) => void;
	};
	let { examples, summary, onpick }: Props = $props();

	let open = $state(false);

	function pick(key: string, example: string) {
		onpick?.(key, example);
		open = false; // filled the query box — close so results are visible
	}
</script>

<Popover.Root bind:open>
	<Popover.Trigger
		class={buttonVariants({ variant: 'ghost', size: 'xs' })}
		title="What each search mode does, with examples"
	>
		<HelpCircle />
		<span>Help</span>
	</Popover.Trigger>
	<Popover.Portal>
		<Popover.Content
			side="bottom"
			align="end"
			sideOffset={6}
			class="border-border bg-popover text-popover-foreground z-50 w-[min(92vw,400px)] rounded-lg border p-3 text-xs shadow-md"
		>
			<p class="text-muted-foreground mb-2">{summary}</p>
			<div class="text-foreground mb-1.5 font-medium">Try an example</div>
			<div class="grid gap-0.5">
				{#each Object.entries(examples) as [key, info] (key)}
					<button
						type="button"
						onclick={() => pick(key, info.example)}
						class="hover:bg-muted grid grid-cols-[84px_1fr] items-baseline gap-2 rounded-md px-2 py-1.5 text-left transition-colors"
					>
						<span class="text-foreground font-medium">{info.label}</span>
						<span class="min-w-0">
							<code class="bg-muted text-primary rounded-md px-1.5 py-0.5 font-mono text-xs">
								{info.example}
							</code>
							<span class="text-muted-foreground mt-0.5 block">{info.explain}</span>
						</span>
					</button>
				{/each}
			</div>

			<div
				class="border-border bg-muted/40 text-muted-foreground mt-2 flex items-start gap-1.5 rounded-lg border border-dashed p-2"
			>
				<ImageIcon class="mt-0.5 size-3.5 shrink-0" />
				<span
					><strong class="text-foreground">Attach an image</strong> (Image, or drop one on the search)
					to add a visual pass.</span
				>
			</div>
			<div class="mt-2"><AllShortcuts onopen={() => (open = false)} /></div>
		</Popover.Content>
	</Popover.Portal>
</Popover.Root>
