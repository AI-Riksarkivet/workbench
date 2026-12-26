<script lang="ts">
	// A page of items as a list of links onto the canvas, each named by its document where its row is read, with its
	// state and who worked it: what the Browse and Review tabs list before a person walks them one at a time.
	import { Badge } from '@ui-kit/core/badge';
	import { Button } from '@ui-kit/core/button';
	import { cardVariants } from '@ui-kit/core/card';
	import * as Empty from '@ui-kit/core/empty';
	import { ChevronLeft, ChevronRight, SearchX } from '@lucide/svelte';
	import type { Snippet } from 'svelte';

	import { corpusRows } from '#lib/api/projects.api.ts';
	import { datasetView } from '#lib/api/explore.api.ts';
	import { indexRows, rowFor, rowKeysFor } from './corpus-rows.ts';
	import AutoMark from './AutoMark.svelte';
	import { itemName } from '#lib/item-name.ts';
	import PersonName from '#lib/identity/PersonName.svelte';
	import ItemThumb from './ItemThumb.svelte';
	import StateWord from './StateWord.svelte';
	import type { People, TaskDetail } from '#lib/api/projects.types.ts';

	let {
		tasks,
		people = {},
		href,
		page,
		pages,
		onpage,
		consensusN = 1,
		testid,
		aside,
	}: {
		tasks: readonly TaskDetail[];
		people?: People;
		/** Where an item opens. */
		href: (task: TaskDetail) => string;
		/** 1-based, of `pages`. */
		page: number;
		pages: number;
		onpage: (page: number) => void;
		consensusN?: number;
		testid: string;
		/** A line under an item's row: what a screen adds of its own (the Review tab's judge). */
		aside?: Snippet<[TaskDetail]>;
	} = $props();

	const rowReads = $derived(
		[...Map.groupBy(tasks, (t) => t.source.where ?? null)].map(([dataset, group]) =>
			corpusRows({ dataset, keys: rowKeysFor(group) }),
		),
	);
	const rowIndex = $derived(
		new Map(
			rowReads.flatMap((r) => [...indexRows(r.current?.rows ?? [], r.current?.keyFields ?? [])]),
		),
	);
	function nameOf(task: TaskDetail): string {
		const row = rowFor(task, rowIndex);
		const view = task.source.where ? datasetView(task.source.where).current : undefined;
		return (row && view ? itemName(view, row) : null) ?? task.source.keys[0] ?? task.task_id;
	}
	const replica = (task: TaskDetail): string | null =>
		task.replica_of ? `Replica ${/-r(\d+)$/.exec(task.task_id)?.[1] ?? '?'}/${consensusN}` : null;
</script>

{#if tasks.length === 0}
	<Empty.Root variant="card" size="sm" data-testid={testid}>
		<Empty.Header>
			<Empty.Media variant="icon"><SearchX /></Empty.Media>
			<Empty.Title>No items match</Empty.Title>
		</Empty.Header>
	</Empty.Root>
{:else}
	<ul
		class={cardVariants({ class: 'divide-border flex flex-col divide-y overflow-hidden' })}
		data-testid={testid}
	>
		{#each tasks as task (task.task_id)}
			<!-- The whole row is the link's to press; the names on it keep their tooltips above it. -->
			<li
				class="hover:bg-accent has-[a:focus-visible]:ring-ring relative flex items-center gap-3 px-3 py-2 text-sm transition-colors duration-(--duration-fast) has-[a:focus-visible]:ring-2 has-[a:focus-visible]:ring-inset"
			>
				<ItemThumb {task} />
				<div class="flex min-w-0 flex-1 flex-col gap-1">
					<div class="flex min-w-0 items-center gap-3">
						<!-- `href` is resolved by `linkWith`. -->
						<!-- eslint-disable svelte/no-navigation-without-resolve -->
						<a
							class="min-w-0 truncate outline-none after:absolute after:inset-0"
							href={href(task)}
							title={task.task_id}>{nameOf(task)}</a
						>
						<!-- eslint-enable svelte/no-navigation-without-resolve -->
						{#if replica(task)}
							<Badge variant="outline">{replica(task)}</Badge>
						{/if}
						<AutoMark acceptance={task.auto_acceptance} />
					</div>
					{#if aside}{@render aside(task)}{/if}
				</div>
				<StateWord state={task.state} class="w-36 shrink-0" />
				<span class="text-muted-foreground relative z-1 w-64 shrink-0 truncate text-right text-xs">
					{#if task.submitted_by}
						by <PersonName principal={task.submitted_by} {people} />
					{:else if task.assignee}
						held by <PersonName principal={task.assignee} {people} />
					{/if}
					{#if task.reviewed_by}
						· reviewed by <PersonName principal={task.reviewed_by} {people} />
					{/if}
				</span>
			</li>
		{/each}
	</ul>
{/if}
{#if pages > 1}
	<div class="flex items-center justify-end gap-2 text-xs">
		<span class="text-muted-foreground tabular-nums">Page {page} of {pages}</span>
		<Button
			variant="secondary"
			size="icon-sm"
			aria-label="Previous page"
			disabled={page <= 1}
			onclick={() => onpage(page - 1)}
		>
			<ChevronLeft class="size-4" />
		</Button>
		<Button
			variant="secondary"
			size="icon-sm"
			aria-label="Next page"
			disabled={page >= pages}
			onclick={() => onpage(page + 1)}
		>
			<ChevronRight class="size-4" />
		</Button>
	</div>
{/if}
