<script lang="ts">
	import Facts from '#lib/explore/components/facts.svelte';
	import RowPreview from '#lib/explore/components/row-preview.svelte';
	import { itemTitle } from '#lib/item-name.ts';
	import { cardVariants } from '@ui-kit/core/card';
	import type { Document } from '@workbench/explorer-api';
	import { activeView } from '@workbench/explorer-api/descriptor';
	import { fmtTime } from '#lib/explore/utils.ts';

	type Props = {
		doc: Document;
		active?: boolean;
		onclick?: () => void;
	};
	let { doc, active = false, onclick }: Props = $props();

	// The active dataset view — title/duration/metadata come from the descriptor,
	// so this gallery tile renders any dataset's document schema.
	const view = activeView();
	const title = $derived(itemTitle(view, doc));
	const duration = $derived(view.duration(doc));
	/** What the dataset declares of the document, each under its word. */
	const facts = $derived(view.facts(doc, duration !== null));
</script>

<button
	type="button"
	{onclick}
	aria-pressed={active}
	class={cardVariants({
		interactive: true,
		selected: active,
		class: 'flex h-full w-full flex-col text-left',
	})}
>
	{#if view.hasPreview}
		<div class="bg-muted relative aspect-video w-full overflow-hidden">
			<RowPreview row={doc} class="h-full w-full object-cover object-top" />
			{#if duration != null}
				<span
					class="absolute right-1.5 bottom-1.5 rounded-xs bg-black/70 px-1.5 py-0.5 text-xs text-white tabular-nums"
				>
					{fmtTime(duration)}
				</span>
			{/if}
		</div>
	{/if}
	<div class="flex w-full flex-1 flex-col gap-1.5 p-3">
		<span class="line-clamp-2 text-sm leading-snug wrap-anywhere">{title}</span>
		<Facts {facts} span={view.hasPreview || duration === null ? null : fmtTime(duration)} />
	</div>
</button>
