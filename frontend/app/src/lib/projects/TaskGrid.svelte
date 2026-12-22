<script lang="ts">
	// The queue as a GRID of tiles — the mode you scan a corpus of page images in.
	//
	// A list is how you audit a queue; a grid is how you judge one. "Which of these forty are
	// letters" is one glance at thumbnails and forty rows of `fe00cd746463ad2c/1/12` in a table.
	// Label Studio's Data Manager opens image data in exactly this mode for exactly this reason.
	//
	// It shares ONE selection with the table (`rowSelection`, keyed by task id, bound from the
	// parent), so every bulk action works identically from either mode. That is what makes this a
	// second VIEW rather than a second, weaker table.
	import { Button } from '@ui-kit/core/button';
	import { cardVariants } from '@ui-kit/core/card';
	import { Chip } from '@ui-kit/core/chip';
	import { Checkbox } from '@ui-kit/core/checkbox';
	import type { RowSelectionState } from '@ui-kit/core/data-table';

	import { predictedLabels } from './item-columns.ts';
	import StateWord from './StateWord.svelte';
	import { cardCaption } from './queue-view.ts';
	import { taskImageUrl } from './task-media.ts';
	import type { TaskDetail } from '#lib/api/projects.types.ts';
	import MediaThumb from './MediaThumb.svelte';

	let {
		tasks,
		nameOf,
		selection = $bindable({}),
		onopen,
	}: {
		/** The tasks to show — already filtered and sorted by the parent, so the grid and the table
		 *  can never disagree about WHICH items are in view. */
		tasks: TaskDetail[];
		/** The item's name (its document and where in it), once its row is read. */
		nameOf: (task: TaskDetail) => string | null;
		/** The shared selection, keyed by task id. Bindable so ticking a tile is the same act as
		 *  ticking a row: the bulk bar reads one object either way. */
		selection?: RowSelectionState;
		/** Open one item for REVIEW beside the queue: a pane beside the table, not the drawing canvas. */
		onopen?: (task: TaskDetail) => void;
	} = $props();

	function toggle(taskId: string): void {
		// Rebuilt rather than mutated: `rowSelection` is TanStack's own state object, and replacing it
		// is what makes the table re-render when a tile is ticked.
		const next = { ...selection };
		if (next[taskId]) delete next[taskId];
		else next[taskId] = true;
		selection = next;
	}
</script>

<div
	class="grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-4"
	data-testid="task-grid"
	role="group"
	aria-label="Items as pictures"
>
	{#each tasks as task (task.task_id)}
		{@const src = taskImageUrl(task)}
		{@const picked = Boolean(selection[task.task_id])}
		{@const name = nameOf(task) ?? cardCaption(task)}
		<!-- The whole tile is the SELECT target, not just the checkbox: at this size the checkbox is a
		     16px hit area, and selecting is the action this mode exists for. Reviewing one item is the
		     secondary action and takes the explicit button below. -->
		<div
			class={[
				cardVariants({ selected: picked }),
				'group relative flex flex-col overflow-hidden transition-shadow duration-(--duration-fast)',
			]}
			data-testid="task-tile"
			data-selected={picked}
		>
			<button
				type="button"
				class="focus-visible:ring-ring block w-full text-left outline-none focus-visible:ring-2 focus-visible:ring-inset"
				aria-label="Select {name}"
				aria-pressed={picked}
				onclick={() => toggle(task.task_id)}
			>
				<!-- One component for every preview: `MediaThumb` answers a missing and a broken image alike
				     with the media type's own glyph. -->
				<MediaThumb {src} kind={task.media?.kind ?? 'image'} alt="" ratio="h-44" fit="contain" />
			</button>

			<div class="absolute top-2 left-2">
				<Checkbox
					checked={picked}
					onCheckedChange={() => toggle(task.task_id)}
					aria-label="Select"
				/>
			</div>

			<div class="flex flex-col gap-1.5 px-3 py-2.5">
				<span class="truncate text-sm" title={task.source.keys.join(', ')}>{name}</span>
				<div class="flex h-6 items-center justify-between gap-2">
					<StateWord state={task.state} />
					{#if onopen}
						<Button
							variant="ghost"
							size="xs"
							class="-mr-2"
							aria-label="Look at {name} beside the pictures"
							onclick={() => onopen?.(task)}>Look</Button
						>
					{/if}
				</div>

				<!-- The SUGGESTED label, `secondary` so it can never be mistaken for an accepted one. -->
				{#if predictedLabels(task).length > 0}
					<div class="flex flex-wrap gap-1">
						{#each predictedLabels(task) as label (label)}
							<Chip {label} title="suggested — not reviewed" />
						{/each}
					</div>
				{/if}
			</div>
		</div>
	{/each}
</div>
