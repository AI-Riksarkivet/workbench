<script lang="ts">
	import Facts from '#lib/explore/components/facts.svelte';
	import RowPreview from '#lib/explore/components/row-preview.svelte';
	import type { Document } from '@workbench/explorer-api';
	import { activeView } from '@workbench/explorer-api/descriptor';
	import { fmtTime, cn } from '#lib/explore/utils.ts';

	type Props = {
		doc: Document;
		active?: boolean;
		onclick?: () => void;
	};
	let { doc, active = false, onclick }: Props = $props();

	// The active dataset view — title/duration/metadata come from the descriptor,
	// so this gallery tile renders any dataset's document schema.
	const view = activeView();
	const title = $derived(view.title(doc));
	const duration = $derived(view.duration(doc));
	/** What the dataset declares of the document, each under its word, but for one that only repeats the title. */
	const facts = $derived(view.metadata(doc).filter((m) => m.value !== title));
</script>

<button
	type="button"
	{onclick}
	aria-pressed={active}
	class={cn(
		'bg-background flex h-full w-full flex-col overflow-hidden text-left transition-colors duration-(--duration-fast)',
		'focus-visible:ring-ring outline-none focus-visible:ring-2',
		active ? 'bg-secondary ring-primary ring-2' : 'hover:bg-accent',
	)}
>
	<div class="bg-muted relative aspect-video w-full overflow-hidden">
		<RowPreview row={doc} class="h-full w-full object-cover object-top" />
		{#if duration != null}
			<span
				class="absolute right-1.5 bottom-1.5 bg-black/70 px-1.5 py-0.5 text-[0.7rem] text-white tabular-nums"
			>
				{fmtTime(duration)}
			</span>
		{/if}
	</div>
	<div class="flex w-full flex-1 flex-col gap-1.5 p-3">
		<span class="line-clamp-2 text-sm leading-snug">{title}</span>
		<Facts {facts} />
	</div>
</button>
