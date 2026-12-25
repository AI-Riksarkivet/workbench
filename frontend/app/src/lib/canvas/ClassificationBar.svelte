<script lang="ts">
	// ITEM-LEVEL CLASSIFICATION — the Label-Studio "Choices" question, over any modality. Renders
	// when the task's ontology declares `tag` classes: one chip per choice, toggled on click; an
	// active chip IS a `tag` row (same insert overlay, undo stack, Save delta and review queue as
	// every other annotation). Multilabel by design; single-choice enforcement is the ontology
	// validator's job at submit, not the bar's.
	import { Check } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import type { AnnotatorController } from './controller.svelte.ts';

	let { controller }: { controller: AnnotatorController } = $props();

	const classes = $derived(controller.tagClasses);
	const active = $derived(controller.activeTags);
	const meanings = $derived(new Map(controller.classDefs.map((c) => [c.name, c.meaning])));
</script>

{#if classes.length > 0}
	<div
		class="border-sidebar-border bg-sidebar flex w-full shrink-0 flex-wrap items-center gap-1.5 border-b px-3 py-1"
		role="group"
		aria-labelledby="classify-item"
		data-testid="classification-bar"
	>
		<span id="classify-item" class="text-muted-foreground mr-1 text-sm">Classify the item</span>
		{#each classes as c (c)}
			<Button
				variant={active.has(c) ? 'secondary' : 'outline'}
				size="sm"
				aria-pressed={active.has(c)}
				disabled={!controller.editing}
				title={controller.heldHint ?? (meanings.get(c) || undefined)}
				data-testid={`classify-${c}`}
				onclick={() => controller.toggleTag(c)}
			>
				{#if active.has(c)}<Check />{/if}
				{c}
			</Button>
		{/each}
	</div>
{/if}
