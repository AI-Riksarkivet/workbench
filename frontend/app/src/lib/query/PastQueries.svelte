<script lang="ts">
	/**
	 * The queries the reader ran on this dataset, the newest first (`./past.svelte.ts`), in a popover of the Query panel's
	 * toolbar: one is put in the editor with the values it ran with, or run again as well. How each ended stands under it.
	 */
	import { Check, CircleStop, History, TriangleAlert } from '@lucide/svelte';
	import { Button, buttonVariants } from '@ui-kit/core/button';
	import * as Popover from '@ui-kit/core/popover';
	import { formatRelative, formatZoned } from '@ui-kit/core/utils';
	import type { Asked } from '#lib/api/query.api.ts';
	import FitTip from '#lib/dock/FitTip.svelte';
	import { counted } from '#lib/words.ts';
	import { readTime } from '#lib/dock/panel-footer.ts';
	import { afterClosing } from './after-closing.ts';
	import type { PastQuery } from './history.ts';
	import { past } from './past.svelte.ts';
	import { consoles } from './query.svelte.ts';
	import QueryRow from './QueryRow.svelte';
	import { LANGUAGES } from './words.ts';

	let { ontake, onrun }: { ontake: (asked: Asked) => void; onrun: (asked: Asked) => void } =
		$props();

	let open = $state(false);
	const { choose, onCloseAutoFocus } = afterClosing();
	function done(act: () => void): void {
		choose(act);
		open = false;
	}

	/** Those that can be asked here: a dataset whose description names no graph any more is asked nothing of one. */
	const listed = $derived(
		past.list.filter(({ asked }) => consoles.refusalOf(asked.language) === null),
	);
	const ENDED = {
		answered: { Icon: Check, look: 'text-muted-foreground' },
		failed: { Icon: TriangleAlert, look: 'text-destructive-ink' },
		cancelled: { Icon: CircleStop, look: 'text-muted-foreground' },
	} as const;
	const howEnded = ({ ended, rows, ms }: PastQuery): string =>
		ended === 'answered'
			? `${counted(rows ?? 0, 'row')} · ${readTime(ms)}`
			: `${ended === 'failed' ? 'Failed' : 'Cancelled'} after ${readTime(ms)}`;
</script>

<Popover.Root bind:open onOpenChange={() => (past.cleared = null)}>
	<FitTip tip="The queries you ran on this dataset">
		{#snippet control(props)}
			<Popover.Trigger
				{...props}
				class={buttonVariants({ variant: 'ghost', size: 'xs' })}
				aria-label="History"
			>
				<History /><span data-fit-word>History</span>
			</Popover.Trigger>
		{/snippet}
	</FitTip>
	<Popover.Content
		align="start"
		class="flex max-h-[min(28rem,var(--bits-popover-content-available-height))] w-96 flex-col text-xs"
		role="dialog"
		aria-label="The queries you ran on this dataset"
		{onCloseAutoFocus}
	>
		{#if listed.length === 0}
			<p class="text-muted-foreground p-3">
				The queries you run on this dataset are listed here, to be run again.
			</p>
		{:else}
			<ul class="min-h-0 flex-1 overflow-y-auto p-1" aria-label="Past queries">
				{#each listed as run (run)}
					{@const { asked, at, ended } = run}
					{@const { Icon, look } = ENDED[ended]}
					<QueryRow
						{asked}
						more={formatZoned(at)}
						ontake={() => done(() => ontake(asked))}
						onrun={() => done(() => onrun(asked))}
					>
						{#snippet about()}
							<span class="text-muted-foreground mt-0.5 flex items-center gap-1.5">
								<Icon class={['size-3 shrink-0', look]} aria-hidden="true" />
								<span class="truncate tabular-nums"
									>{howEnded(run)} · {formatRelative(at)}{consoles.noGraph === null
										? ` · ${LANGUAGES[asked.language]}`
										: ''}</span
								>
							</span>
						{/snippet}
					</QueryRow>
				{/each}
			</ul>
		{/if}
		{#if listed.length > 0 || past.unkept !== null || past.cleared !== null}
			<div class="border-border text-muted-foreground flex items-center gap-2 border-t px-3 py-1.5">
				<span role="status"
					>{past.cleared !== null
						? 'The list was cleared.'
						: past.unkept === null
							? 'Kept in this browser, without their rows.'
							: `Kept until this page closes: ${past.unkept}.`}</span
				>
				{#if listed.length > 0 || past.cleared !== null}
					<!-- One button, so that the focus is on Undo as the list it cleared goes. -->
					<Button
						variant={past.cleared === null ? 'ghost' : 'secondary'}
						size="xs"
						class="-mr-1.5 ml-auto shrink-0"
						onclick={() => void (past.cleared === null ? past.clear() : past.restore())}
						>{past.cleared === null ? 'Clear' : 'Undo'}</Button
					>
				{/if}
			</div>
		{/if}
	</Popover.Content>
</Popover.Root>
