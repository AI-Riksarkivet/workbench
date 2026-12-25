<script lang="ts">
	/**
	 * The labels shown on the item open, as a list at the Player's foot: how many each publish has on it, what is of the
	 * item as a whole, and what the reader should know of them (a bound that left some out, another version of the item);
	 * opened, every label by its class, time and words, which is how the keyboard reaches what the card beside the pointer
	 * says. An entry pointed at or focused lights its mark; pressed, it says what the label says, and a timed one goes to
	 * its moment.
	 */
	import { ChevronRight } from '@lucide/svelte';
	import type { MediaKind } from '@workbench/labeling/shape-types';
	import { Button } from '@ui-kit/core/button';
	import { Chip } from '@ui-kit/core/chip';
	import { ClassMark } from '@ui-kit/core/class-mark';
	import * as Collapsible from '@ui-kit/core/collapsible';
	import { counted } from '#lib/dock/panel-footer.ts';
	import {
		listedLabels,
		madeOn,
		nameOf,
		notesOf,
		timeOf,
		timeText,
		wholeNames,
		wordsOf,
	} from '#lib/explore/drawn-labels.ts';
	import type { LabelsShown } from '#lib/explore/labels.svelte.ts';
	import type { PointedLabel } from '#lib/explore/labels-on-picture.svelte.ts';
	import LabelFacts from './LabelFacts.svelte';
	import PublishSwatch from './PublishSwatch.svelte';

	let {
		shown,
		media,
		open = $bindable(false),
		onpoint,
		onseek,
	}: {
		shown: LabelsShown;
		/** What kind of item is open: the labels it can show are counted, and it is named. */
		media: MediaKind;
		/** Whether the list stands open. */
		open?: boolean;
		/** An entry is pointed at or focused, or none is. */
		onpoint: (label: PointedLabel | null) => void;
		/** Go to a timed label's moment. */
		onseek: (seconds: number) => void;
	} = $props();

	/** How many entries are added at a time: an item may have thousands. */
	const STEP = 100;
	/** How many entries each publish lists, and the entry that is opened. */
	let most = $state<Record<string, number>>({});
	let opened = $state<string | null>(null);

	const THIS: Record<MediaKind, string> = {
		image: 'this page',
		audio: 'this recording',
		video: 'this video',
		text: 'this text',
	};
	const lists = $derived(
		shown.drawn.map((drawn) => ({ drawn, entries: listedLabels(drawn, media) })),
	);
	const total = $derived(lists.reduce((sum, { entries }) => sum + entries.length, 0));
	const two = $derived(lists.length > 1);
	const summary = $derived(
		two
			? lists
					.map(({ drawn, entries }) => `${drawn.name} ${entries.length.toLocaleString()}`)
					.join(' · ')
			: `${counted(total, 'label')} on ${THIS[media]}`,
	);
	/** Whether any were made on another version of the data: a word beside the count, and which in the list. */
	const elsewhere = $derived(lists.some(({ drawn }) => madeOn(drawn) !== null));
	/** What the item as a whole is, said beside the count of one publish while the list, which says it too, is folded; of two,
	 *  the list says each its own. */
	const whole = $derived(lists.length === 1 ? wholeNames(lists[0]!.drawn) : []);
</script>

{#if shown.on}
	<section class="shrink-0 text-xs" aria-label="Labels of this item" data-testid="item-labels">
		{#if total > 0}
			<Collapsible.Root bind:open>
				<Collapsible.Trigger
					class="text-muted-foreground hover:bg-muted/60 focus-visible:ring-ring/50 flex w-full min-w-0 items-center gap-1.5 px-3 py-1.5 transition-colors outline-none focus-visible:ring-3 focus-visible:ring-inset"
				>
					<ChevronRight
						class={['size-3.5 shrink-0 transition-transform', open && 'rotate-90']}
						aria-hidden="true"
					/>
					<span class="truncate" title={summary}>{summary}</span>
					{#if elsewhere}
						<span class="shrink-0">· from another version of the data</span>
					{/if}
					{#if !open}
						{#each whole as name (name)}
							<Chip label={name} title="Set on the whole item" />
						{/each}
					{/if}
				</Collapsible.Trigger>
				<Collapsible.Content>
					<div
						class="max-h-56 overflow-y-auto pb-1"
						role="presentation"
						onpointerleave={() => onpoint(null)}
					>
						{#each lists as { drawn, entries } (drawn.publish.table)}
							{@const table = drawn.publish.table}
							{@const listed = most[table] ?? STEP}
							{#if two}
								<h3 class="text-muted-foreground flex items-center gap-1.5 px-3 pt-1.5 pb-1">
									<PublishSwatch outlined={drawn.outlined} />{drawn.name}
								</h3>
							{/if}
							{#if madeOn(drawn) !== null}
								<p class="text-muted-foreground px-3 pb-1" data-testid="labels-made-on">
									{madeOn(drawn)}
								</p>
							{/if}
							<ul aria-label="Labels of {drawn.name}">
								{#each entries.slice(0, listed) as entry (entry.key)}
									{@const { row } = entry}
									{@const words = wordsOf(drawn, row)}
									{@const time = timeOf(drawn, entry)}
									{@const point = () => onpoint({ table, row: row.index })}
									<li>
										<button
											type="button"
											class="hover:bg-muted/60 focus-visible:ring-ring flex w-full min-w-0 items-center gap-2 px-3 py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset"
											aria-expanded={opened === entry.key}
											onpointerenter={point}
											onfocus={point}
											onblur={() => onpoint(null)}
											onclick={() => {
												opened = opened === entry.key ? null : entry.key;
												if (time !== null) onseek(time.start);
											}}
										>
											<ClassMark colour={row.label ? shown.colours.get(row.label) : undefined} />
											<span class="shrink-0">{nameOf(row)}</span>
											{#if words}
												<span class="text-muted-foreground min-w-0 truncate">{words}</span>
											{/if}
											{#if time !== null}
												<span class="text-muted-foreground ml-auto shrink-0 tabular-nums"
													>{timeText(drawn, entry)}</span
												>
											{/if}
										</button>
										{#if opened === entry.key}
											<div class="pt-0.5 pr-3 pb-2 pl-7.5">
												<LabelFacts {drawn} label={entry} colours={shown.colours} named={false} />
											</div>
										{/if}
									</li>
								{/each}
							</ul>
							{#if entries.length > listed}
								<Button
									variant="ghost"
									size="xs"
									class="ml-2"
									onclick={() => (most = { ...most, [table]: listed + STEP })}
									>Show more of {counted(entries.length, 'label')}</Button
								>
							{/if}
						{/each}
					</div>
				</Collapsible.Content>
			</Collapsible.Root>
		{:else if shown.drawn.length > 0}
			<p class="text-muted-foreground px-3 py-1.5" role="status">
				No labels on {THIS[media]}
			</p>
		{:else if shown.reading}
			<p class="text-muted-foreground px-3 py-1.5" role="status">Reading the labels…</p>
		{/if}
		{#each shown.drawn as drawn (drawn.publish.table)}
			{#each notesOf(drawn) as note (note)}
				<p class="text-muted-foreground px-3 pb-1.5" data-testid="labels-note">
					{two ? `${drawn.name}: ${note}` : note}
				</p>
			{/each}
		{/each}
		{#each shown.notDrawn as { id, name, why, again } (id)}
			<p class="px-3 pb-1.5 [overflow-wrap:anywhere]" role="status" data-testid="labels-not-shown">
				The labels of {name} are not shown: {why}.
				{#if again}
					<Button variant="ghost" size="xs" onclick={again}>Try again</Button>
				{/if}
			</p>
		{/each}
	</section>
{/if}
