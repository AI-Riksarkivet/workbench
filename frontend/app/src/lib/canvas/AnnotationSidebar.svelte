<script lang="ts">
	// Right inspector pane: what the person is doing with the item (`head`, the task panel), how to label it (`guide`), its
	// annotations as a list or the one selected, the layers and the history. Controlled by the controller.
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
		guide,
		people,
	}: {
		controller: AnnotatorController;
		head?: Snippet;
		guide?: Snippet;
		/** The names of the people the item names. */
		people?: People;
	} = $props();

	// browse mode when nothing is selected: compact list vs full sortable table
	let view = $state<'list' | 'table'>('list');

	/** The one annotation open in place of the list. */
	const one = $derived(
		controller.table !== null && !controller.multiSelect && controller.selected !== null,
	);
	/** The room the list asks for: its filter and its entries up to five. */
	const listRoom = $derived(
		controller.listEntries.length > 0
			? `${3 + 2.5 * Math.min(5, controller.listEntries.length)}rem`
			: 'auto',
	);

	const summary = $derived.by(() => {
		const counts = new Map<string, number>();
		for (const r of controller.shapes) counts.set(r.status, (counts.get(r.status) ?? 0) + 1);
		return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
	});
</script>

<!-- In a short window what is in here gives way in this order, each scrolling its own content: the Layers and the History
     to their headings, the annotations to about three entries (`AnnotationList.svelte`) or the open one to its least
     height, then the guide to its heading. The task's panel gives nothing and stays at the top: its actions are what the
     person came to press. Where even that is more than the window holds, all under the panel scrolls. -->
<aside
	class="bg-card cut-lines cut-fade flex h-full w-full min-w-0 flex-col overflow-y-auto"
	data-testid="annotation-sidebar"
>
	{#if head}
		<div class="bg-card sticky top-0 z-30 shrink-0" data-testid="sidebar-head">
			{@render head()}
		</div>
	{/if}
	{#if guide}
		<div
			class="cut-lines cut-fade shrink overflow-y-auto has-[section]:min-h-9"
			data-testid="sidebar-guide"
		>
			{@render guide()}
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
		{#if one}
			<Button variant="ghost" size="sm" class="ml-auto" onclick={() => controller.select(null)}>
				<ChevronLeft class="size-3.5" /> Back to list
			</Button>
		{:else}
			<ToggleGroup.Root
				label="Show as"
				size="sm"
				class="ml-auto"
				value={view}
				onValueChange={(next) => (view = next === 'table' ? 'table' : 'list')}
			>
				<ToggleGroup.Item value="list" aria-label="List" title="List"><List /></ToggleGroup.Item>
				<ToggleGroup.Item value="table" aria-label="Table" title="Table"><Table /></ToggleGroup.Item
				>
			</ToggleGroup.Root>
		{/if}
	</header>

	<!-- Each shape's own status, worded so it is not read as the item's review (the panel above says that); the open one
	     says its own. -->
	{#if !one}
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
	{/if}

	<div
		class={['flex flex-col', one && 'cut-lines cut-fade min-h-60 overflow-y-auto']}
		style:flex="1 60 {one ? 'auto' : listRoom}"
		data-testid="sidebar-annotations"
	>
		{#if controller.table === null}
			<!-- Nobody knows what is on it: nothing is said of it while it is read, and why it is not once that failed. -->
			{#if controller.withheld}
				<p class="text-muted-foreground px-3 py-2 text-sm" data-testid="annotations-withheld">
					Only the item’s annotator and its reviewers see its annotations.
				</p>
			{:else if controller.opening === 'failed'}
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
			<AnnotationDetail {controller} />
		{:else if view === 'table'}
			<AnnotationTable {controller} />
		{:else}
			<AnnotationList {controller} />
		{/if}
	</div>

	<!-- Never less than its sections' own headings, so each is always there to open: the Layers, and the History where
	     the reader may read the item's work. -->
	<div
		class={[
			'max-h-[40%] shrink-[4000] overflow-y-auto',
			controller.mayRead ? 'min-h-19' : 'min-h-10',
		]}
	>
		<LayerPanel {controller} {people} />
		{#if controller.mayRead}<VersionHistoryPanel {controller} />{/if}
	</div>
</aside>
