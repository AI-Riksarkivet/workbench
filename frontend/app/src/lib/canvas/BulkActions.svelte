<script lang="ts">
	// Bulk-actions bar — shown when >1 annotation is multi-selected (Shift/Ctrl-click).
	// Accept/reject/label the whole selection at once (Label Studio "apply to selection"),
	// all through the controller's picked LabelOp seam.
	import { Check, X } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { buttonsOf, isTree } from '#lib/labels/class-tree.ts';
	import ClassMenu from './ClassMenu.svelte';
	import { regionClasses } from './classes.ts';
	import type { AnnotatorController } from './controller.svelte.ts';

	let { controller }: { controller: AnnotatorController } = $props();
</script>

<div class="border-border bg-muted/40 flex flex-col gap-2 border-b p-3" data-testid="bulk-actions">
	<div class="flex items-center justify-between gap-2">
		<span class="text-sm tabular-nums">{controller.selectedSet.size} selected</span>
		<Button variant="ghost" size="xs" onclick={() => controller.clearSelection()}>Clear</Button>
	</div>
	<div class="flex gap-1">
		<Button
			variant="secondary"
			size="sm"
			class="flex-1"
			onclick={() => controller.bulkStatus('accepted')}
		>
			<Check class="size-3.5" /> Accept all
		</Button>
		<Button
			variant="secondary"
			size="sm"
			class="flex-1"
			onclick={() => controller.bulkStatus('rejected')}
		>
			<X class="size-3.5" /> Reject all
		</Button>
	</div>
	{#if controller.labelClasses.length}
		{@const offered = regionClasses(controller.classDefs)}
		{@const buttons = buttonsOf(offered, isTree(controller.classDefs))}
		<!-- Same quick-label buttons as the detail pane, so the two ways to relabel look alike. -->
		<div class="flex flex-wrap gap-1" title="Apply label to all selected">
			{#each isTree(controller.classDefs) ? buttons.map((c) => c.name) : controller.labelClasses as lc (lc)}
				<Button variant="secondary" size="xs" onclick={() => controller.applyLabel(lc)}>
					{lc}
				</Button>
			{/each}
			{#if buttons.length < offered.length}
				<ClassMenu
					classes={controller.classDefs}
					{offered}
					colours={controller.classColour}
					onpick={(name) => controller.applyLabel(name)}
				/>
			{/if}
		</div>
	{/if}
</div>
