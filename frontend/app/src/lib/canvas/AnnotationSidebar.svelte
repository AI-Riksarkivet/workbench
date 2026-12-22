<script lang="ts">
	// Right inspector pane: what the person is doing with the item (`head`, the task panel), then its annotations as a
	// list or the one selected, the layers and the history. Controlled by the controller.
	import type { Snippet } from 'svelte';
	import { ChevronLeft, List, Table } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { StatusMark } from '@ui-kit/core/status-mark';
	import * as ToggleGroup from '@ui-kit/core/toggle-group';
	import type { People } from '#lib/api/projects.types.ts';
	import { STATUS_MEANING, statusTone, statusWord } from './statusStyle.ts';
	import AnnotationDetail from './AnnotationDetail.svelte';
	import AnnotationList from './AnnotationList.svelte';
	import AnnotationTable from './AnnotationTable.svelte';
	import BulkActions from './BulkActions.svelte';
	import LayerPanel from './LayerPanel.svelte';
	import VersionHistoryPanel from './VersionHistoryPanel.svelte';
	import type { AnnotatorController } from './controller.svelte.ts';

	let {
		controller,
		head,
		people,
	}: {
		controller: AnnotatorController;
		head?: Snippet;
		/** The names of the people the item names. */
		people?: People;
	} = $props();

	// browse mode when nothing is selected: compact list vs full sortable table
	let view = $state<'list' | 'table'>('list');

	const summary = $derived.by(() => {
		const counts = new Map<string, number>();
		for (const r of controller.shapes) counts.set(r.status, (counts.get(r.status) ?? 0) + 1);
		return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
	});
</script>

<aside
	class="border-border bg-card flex h-full w-full min-w-0 flex-col border-l"
	data-testid="annotation-sidebar"
>
	<!-- The list keeps the height the sidebar has left, never less than room for five entries: its own scroller holds
	     that least height (`AnnotationList.svelte`), so the bulk actions and the filter above it, in every state, add to
	     it rather than eat it, and the box holding them is never shorter than they are. What is
	     above it (the task's panel, which grows with a refusal or a proposals notice) and the sections below it shrink
	     first, each scrolling its own content, so a short window squeezes them and not the list; the sections below
	     shrink well before the task's panel, whose actions are what the person came to press, down to their headings. -->
	{#if head}
		<div class="min-h-0 shrink-[0.25] overflow-y-auto" data-testid="sidebar-head">
			{@render head()}
		</div>
	{/if}
	<header class="flex shrink-0 items-center gap-2 px-3 pt-2.5">
		<h2 class="text-base">Annotations</h2>
		{#if controller.table !== null}
			<span
				class="text-muted-foreground text-sm tabular-nums"
				title="Shapes on this item (a track counts once)"
				data-testid="shape-count">{controller.shapes.length}</span
			>
		{/if}
		<ToggleGroup.Root
			label="Show as"
			size="sm"
			class="ml-auto"
			value={view}
			onValueChange={(next) => (view = next === 'table' ? 'table' : 'list')}
		>
			<ToggleGroup.Item value="list" aria-label="List" title="List"><List /></ToggleGroup.Item>
			<ToggleGroup.Item value="table" aria-label="Table" title="Table"><Table /></ToggleGroup.Item>
		</ToggleGroup.Root>
	</header>

	<!-- Each shape's own status, worded so it is not read as the item's review (the panel above says that). -->
	<div
		class={[
			'flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-3',
			summary.length > 0 ? 'pt-1 pb-2' : 'pb-1',
		]}
		title={STATUS_MEANING}
		data-testid="shape-status"
	>
		{#if summary.length > 0}<span class="sr-only">Shapes</span>{/if}
		{#each summary as [status, n] (status)}
			<span class="text-muted-foreground flex items-center gap-1.5 text-xs">
				<StatusMark tone={statusTone(status)} />
				<span class="text-foreground tabular-nums">{n}</span>
				{statusWord(status)}
			</span>
		{/each}
	</div>

	<div class="flex flex-[1_0_0] flex-col">
		{#if controller.table === null}
			<!-- Nobody knows what is on it: nothing is said of it while it is read, and why it is not once that failed. -->
			{#if controller.opening === 'failed'}
				<p class="text-muted-foreground px-3 py-2 text-sm" data-testid="annotations-unread">
					The item could not be opened, so its annotations are not listed.
				</p>
			{/if}
		{:else if controller.multiSelect}
			{#if controller.selectedSet.size > 1 && controller.editing}
				<BulkActions {controller} />
			{/if}
			<!-- The list scrolls itself: it draws only the entries in its own view. -->
			<div class="flex flex-1 flex-col">
				<AnnotationList {controller} />
			</div>
		{:else if controller.selected}
			<div class="border-border border-b px-2 py-1.5">
				<Button variant="ghost" size="sm" onclick={() => controller.select(null)}>
					<ChevronLeft class="size-3.5" /> Back to list
				</Button>
			</div>
			<div class="h-60 flex-[1_0_auto] overflow-y-auto">
				<AnnotationDetail {controller} />
			</div>
		{:else if view === 'table'}
			<AnnotationTable {controller} />
		{:else}
			<AnnotationList {controller} />
		{/if}
	</div>

	<!-- Never less than its sections' own headings, so the Layers and the History are always there to open. -->
	<div class="max-h-[40%] min-h-19 shrink-[8] overflow-y-auto">
		<LayerPanel {controller} {people} />
		<VersionHistoryPanel {controller} />
	</div>
</aside>
