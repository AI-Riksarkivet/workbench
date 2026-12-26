<script lang="ts">
	/**
	 * The labels published from this dataset, behind the Player's one "Labels" button: each publish by its project, when
	 * it was made and how many items it has labels of, checked to draw its labels on the item open. A project's older
	 * publishes stand under its newest. The list is asked for when it opens, and never before. Of a publish that is shown
	 * a person may count the labels whose item the dataset no longer has.
	 */
	import { BitsConfig } from 'bits-ui';
	import { Tags } from '@lucide/svelte';
	import { Button, buttonVariants } from '@ui-kit/core/button';
	import { Checkbox } from '@ui-kit/core/checkbox';
	import { GatedAction } from '@ui-kit/core/gated-action';
	import { MiddleTruncation } from '@ui-kit/core/middle-truncation';
	import * as Popover from '@ui-kit/core/popover';
	import { Spinner } from '@ui-kit/core/spinner';
	import type { Publish } from '#lib/api/labels.api.ts';
	import { formatDateTime } from '#lib/dates.ts';
	import FitTip from '#lib/dock/FitTip.svelte';
	import { counted } from '#lib/dock/panel-footer.ts';
	import { goneText, publishName } from '#lib/explore/drawn-labels.ts';
	import { labels } from '#lib/explore/labels.svelte.ts';
	import { MOST_SHOWN } from '#lib/explore/published-labels.ts';
	import PublishSwatch from './PublishSwatch.svelte';

	let {
		dataset,
		off = null,
		within,
	}: {
		dataset: string;
		/** Why this dataset has no published labels to show, or null. */
		off?: string | null;
		/** The element the list opens in while the Player fills the screen. */
		within?: HTMLElement | undefined;
	} = $props();

	const uid = $props.id();
	const listing = $derived(labels.listing(dataset));
	const shown = $derived(labels.shown(dataset));
	const asking = $derived(labels.asking(dataset));
	const failure = $derived(labels.failure(dataset));
	/** Each project's publishes, its newest first, in the order the viewer names them. */
	const projects = $derived([
		...Map.groupBy(listing?.publishes ?? [], (publish) => publish.project_id).values(),
	]);
	/** Why `publish` cannot be turned on, or null. */
	const refusal = (publish: Publish): string | null =>
		publish.undrawn !== null
			? `Not shown: ${publish.undrawn}`
			: shown.length >= MOST_SHOWN && !shown.includes(publish.publish_id)
				? 'Two can be shown at once: turn one off first'
				: null;
	const partial = (publish: Publish): string | null =>
		publish.of_rows !== null && publish.rows < publish.of_rows
			? `Not whole: ${publish.rows.toLocaleString()} of ${counted(publish.of_rows, 'label')} written`
			: null;
</script>

{#snippet entry(publish: Publish, older: boolean)}
	{@const on = shown.includes(publish.publish_id)}
	{@const why = on ? null : refusal(publish)}
	{@const part = partial(publish)}
	{@const count = labels.count(publish.publish_id)}
	{@const when = publish.published_at === null ? 'No date' : formatDateTime(publish.published_at)}
	<li class={['flex gap-2 px-2 py-1.5', older && 'pl-8']}>
		<Checkbox
			id="{uid}-{publish.publish_id}"
			class="mt-px"
			checked={on}
			disabled={why !== null}
			aria-describedby="{uid}-{publish.publish_id}-about"
			onCheckedChange={() => labels.toggle(dataset, publish.publish_id)}
		/>
		<div class="flex min-w-0 flex-1 flex-col gap-0.5">
			<label
				for="{uid}-{publish.publish_id}"
				class={['flex items-center gap-1.5', why !== null && 'text-muted-foreground']}
			>
				{#if older}
					<span class="truncate">{when}</span>
				{:else}
					<MiddleTruncation text={publishName(publish)} class="flex-1" />
				{/if}
				{#if on && shown.length > 1}
					<PublishSwatch outlined={shown.indexOf(publish.publish_id) === 1} />
				{/if}
			</label>
			<div
				id="{uid}-{publish.publish_id}-about"
				class="text-muted-foreground flex flex-col gap-0.5"
			>
				<span
					>{[older ? null : when, publish.items === null ? null : counted(publish.items, 'item')]
						.filter(Boolean)
						.join(' · ')}</span
				>
				{#if part}<span>{part}</span>{/if}
				{#if why}<span>{why}</span>{/if}
			</div>
			{#if on}
				{@const counting = count?.state === 'counting'}
				{#if count?.state === 'made'}
					<span class="text-muted-foreground [overflow-wrap:anywhere]" role="status"
						>{goneText(count.report)}</span
					>
				{:else if count?.state === 'failed'}
					<span class="text-destructive-ink" role="alert"
						>They could not be counted: {count.detail}</span
					>
				{/if}
				<span class="-ml-2 flex items-center">
					<!-- The same button while it counts, so the focus stays on it. -->
					<Button
						variant="ghost"
						size="xs"
						title="Count the labels whose item this dataset no longer has"
						aria-busy={counting}
						aria-disabled={counting}
						onclick={() => {
							if (!counting) void labels.countGone(dataset, publish);
						}}
					>
						{#if counting}
							<Spinner size="sm" label="" aria-hidden="true" />Counting…
						{:else}
							{count === null ? 'Count labels of missing items' : 'Count again'}
						{/if}
					</Button>
					{#if counting}
						<Button
							variant="ghost"
							size="xs"
							onclick={() => labels.stopCounting(publish.publish_id)}>Stop</Button
						>
					{/if}
				</span>
			{/if}
		</div>
	</li>
{/snippet}

<BitsConfig defaultPortalTo={within}>
	<GatedAction allowed={off === null} action="Labels" reason={off ?? ''}>
		<Popover.Root onOpenChange={(open) => open && void labels.ask(dataset)}>
			<FitTip tip="Show the labels published from this dataset" off={off !== null}>
				{#snippet control(props)}
					<Popover.Trigger
						{...props}
						class={buttonVariants({
							variant: shown.length > 0 ? 'secondary' : 'ghost',
							size: 'xs',
						})}
						aria-label={shown.length > 0 ? `Labels, ${shown.length} shown` : 'Labels'}
					>
						<Tags /><span data-fit-word>Labels</span>
					</Popover.Trigger>
				{/snippet}
			</FitTip>
			<Popover.Content
				class="flex max-h-[min(26rem,var(--bits-popover-content-available-height))] w-80 flex-col overflow-y-auto p-1 text-xs"
				role="dialog"
				aria-label="Published labels"
			>
				{#if listing === null && failure === null}
					<Spinner size="sm" label="Reading the published labels…" showLabel class="p-2 text-xs" />
				{:else if failure !== null}
					<p class="text-destructive-ink p-2" role="alert">
						The published labels could not be listed: {failure}
					</p>
					<Button
						variant="ghost"
						size="xs"
						class="self-start"
						disabled={asking}
						onclick={() => void labels.ask(dataset)}>Try again</Button
					>
				{:else if projects.length === 0}
					<p class="text-muted-foreground p-2">
						No published labels of this dataset that you can see.
					</p>
				{:else}
					<ul aria-label="Published labels">
						{#each projects as publishes (publishes[0]?.project_id)}
							{#each publishes as publish, i (publish.publish_id)}
								{@render entry(publish, i > 0)}
							{/each}
						{/each}
					</ul>
				{/if}
				{#each listing?.said ?? [] as said (said)}
					<p class="text-muted-foreground px-2 py-1">{said}.</p>
				{/each}
			</Popover.Content>
		</Popover.Root>
	</GatedAction>
</BitsConfig>
