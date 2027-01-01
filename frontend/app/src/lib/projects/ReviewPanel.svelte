<script lang="ts">
	// REVIEW: a reviewer's fast pass over the work waiting for them, one item at a time on the canvas
	// (`?pass=review`): accept, send back with a note, or fix and accept on the canvas itself, by key, each verdict
	// moving on to the next item in review. Their own submissions are left out: the door refuses a self-review. Where
	// the project has replicas, the canvas sets the group's other replicas beside the item to compare.
	//
	// THE JUDGE (ADR 0026): where the project names one, the list is in its order (flagged first, then not judged yet,
	// then clear; `passParams`), each item marked with what it said, and the pass started here walks that order. The
	// items of the page no judge has read are asked about here, a few at once, and the list read again; a judge that
	// fails is said once and asked no more, and the list works as it does without one.
	import { REVIEW_KEYS, WALK_KEYS } from '#lib/canvas/canvas-keys.ts';
	import Keycaps from '@workbench/keys/Keycaps.svelte';
	import { Button } from '@ui-kit/core/button';
	import * as Empty from '@ui-kit/core/empty';
	import { CircleCheck, Play } from '@lucide/svelte';
	import { untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';

	import { requestJudgement } from '#lib/api/judge.api.ts';
	import { pageTasks } from '#lib/api/projects.api.ts';
	import type { LiveChange } from '#lib/api/live.svelte.ts';
	import { LiveList } from './live-list.ts';
	import { passHref } from '#lib/canvas/task-stream.ts';
	import { linkWith } from '#lib/project.ts';
	import LoadFailure from '#lib/shell/load-failure.svelte';
	import ItemList from './ItemList.svelte';
	import ListSkeleton from './ListSkeleton.svelte';
	import JudgeVerdict from './JudgeVerdict.svelte';
	import { judgeLine, TONE_CLASS } from './judge.ts';
	import { JudgeTopUp } from './judge-top-up.svelte.ts';
	import {
		passParams,
		readItemQuery,
		withPassCount,
		writeItemQuery,
		type ItemQuery,
	} from './item-query.ts';
	import { ANNOTATOR_HINT } from './presentation.ts';
	import { takeVerdict } from './pass-verdict.ts';
	import type { TaskDetail } from '#lib/api/projects.types.ts';
	import { counted } from '#lib/words.ts';

	let {
		projectId,
		me,
		consensusN = 1,
	}: {
		projectId: string;
		me: string | null;
		consensusN?: number;
	} = $props();

	// The last verdict of a pass that came back here with nothing left, said once: taken as the tab opens.
	const told = untrack(() => takeVerdict(projectId));
	const query = $derived(readItemQuery(page.url.searchParams));
	const pageAsked = $derived({
		projectId,
		filter: passParams('review', query, me).toString(),
		limit: query.size,
		offset: (query.page - 1) * query.size,
		judge: true,
	});
	const read = $derived(pageTasks(pageAsked));
	const live = new LiveList(() => ({ read, asked: pageAsked }));
	const listing = $derived(read.current?.ok ? read.current.data : null);
	const tasks = $derived(listing?.details ?? []);
	const judge = $derived(listing?.judge ?? null);
	const line = $derived(judge ? judgeLine(judge) : null);
	/** Whether the items carry the judge's marks: it can be asked, or some item already has its verdict. */
	const marked = $derived(
		judge?.available === true ||
			tasks.some((t) => t.judgement !== null && t.judgement !== undefined),
	);

	// THE TOP-UP (`JudgeTopUp`): the page's items no judge has read are asked about while the list is open, and it stops
	// when the panel goes.
	// It offers only a listing read while this list is open: one held from before (the reviewer gave verdicts on the
	// canvas since) still names the items they decided as waiting, so it is read again first, and nothing is offered
	// while a read is out.
	const topUp = new JudgeTopUp(requestJudgement, async () => read.refresh());
	$effect(() => () => topUp.stop());
	$effect(() => {
		const held = read;
		untrack(() => {
			if (held.current !== undefined && !held.loading) void held.refresh();
		});
	});
	$effect(() => {
		if (!judge?.available || read.loading) return;
		const listed = tasks;
		untrack(() => void topUp.offer(listed));
	});
	/** What each key does on the canvas during the pass; every verdict moves on to the next item. */
	const KEYS = [...Object.values(REVIEW_KEYS), WALK_KEYS.next];
	const link = $derived(linkWith(projectId));
	// A pass started here counts what waits now (`of`, `item-query.readPassCount`), so the canvas reads "item 2 of 3"
	// as the reviewer moves through it, not the shrinking remainder.
	const href = (task: TaskDetail): string =>
		link(
			passHref(
				task,
				projectId,
				'review',
				withPassCount(writeItemQuery({ ...query, page: 1 }, new URLSearchParams()), {
					of: listing?.matched ?? null,
					done: 0,
				}),
			),
		);

	function show(next: ItemQuery): void {
		// oxlint-disable-next-line svelte/no-navigation-without-resolve -- the same path, its query changed
		void goto(`?${writeItemQuery(next, page.url.searchParams)}`, { reset: false });
	}

	/** Read the list again: the project page's Refresh, and the reader's return to the window. */
	export function reload(): void {
		void read.refresh();
	}

	/** Show what other people did to the items of this page (`live-list.ts`); a save of an item's work is not the list's. */
	export function tell(changes: LiveChange[]): void {
		live.tell(changes.filter(({ kind }) => kind !== 'draft'));
	}
	/** Read the page whole where the changes told left its counts out of date. */
	export const catchUp = (): void => live.catchUp();
</script>

{#snippet verdict(task: TaskDetail)}
	{#if task.judgement}
		<JudgeVerdict judgement={task.judgement} />
	{:else if judge?.available}
		<span class="text-muted-foreground text-xs" data-testid="judge-unread">Not checked yet</span>
	{/if}
{/snippet}

<section class="flex flex-col gap-3" data-testid="review-panel">
	{#if read.current && !read.current.ok}
		<LoadFailure
			what="The items in review could not be read."
			detail={read.current.detail}
			status={read.current.status}
			hint={ANNOTATOR_HINT}
			onretry={() => void read.refresh()}
		/>
	{:else if !listing}
		<ListSkeleton said="Reading the items in review…" />
	{:else}
		{#if told}
			<p class="text-success text-sm" role="status" data-testid="review-told">{told}</p>
		{/if}
		{#if listing.matched === 0}
			<Empty.Root variant="card">
				<Empty.Header>
					<Empty.Media variant="icon"><CircleCheck /></Empty.Media>
					<Empty.Title data-testid="review-waiting">Nothing is waiting for your review.</Empty.Title
					>
				</Empty.Header>
			</Empty.Root>
		{:else}
			<div class="flex flex-wrap items-center gap-4">
				<p class="text-sm" data-testid="review-waiting">
					{counted(listing.matched, 'item')}
					{listing.matched === 1 ? 'waits' : 'wait'} for your review.
				</p>
				<!-- The canvas's keys, said once where the pass starts. -->
				<ul class="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
					{#each KEYS as key (key.does)}
						<li class="flex items-center gap-1.5"><Keycaps shortcut={key} />{key.does}</li>
					{/each}
				</ul>
				{#if tasks[0]}
					<Button size="sm" class="ml-auto" href={href(tasks[0])} data-testid="review-start">
						<Play class="size-3.5" /> Start reviewing
					</Button>
				{/if}
			</div>
		{/if}
		{#if topUp.failure !== null}
			<p class={TONE_CLASS.warn} role="alert" data-testid="review-judge">
				The checking model is unavailable: {topUp.failure}
			</p>
		{:else if line && listing.matched > 0}
			<p class={TONE_CLASS[line.tone]} data-testid="review-judge">
				{line.text}{topUp.judging ? ' Asking the checking model…' : ''}
			</p>
		{/if}
		{#if listing.matched > 0}
			<ItemList
				{tasks}
				people={listing.people}
				{href}
				{consensusN}
				page={query.page}
				pages={Math.max(1, Math.ceil(listing.matched / query.size))}
				onpage={(n) => show({ ...query, page: n })}
				testid="review-list"
				aside={marked ? verdict : undefined}
			/>
		{/if}
	{/if}
</section>
