<script lang="ts">
	/**
	 * One fact in the status bar (`status-bar.svelte.ts`): a few plain words, a mark of its tone where the fact is a
	 * state, and, where there is more to say (which tables at which versions; who described the dataset), that detail in
	 * a popover its words open, reachable by the keyboard as by the pointer; one whose detail is a panel of the page
	 * opens it instead (`onpress`). The bar separates the segments.
	 */
	import type { Snippet } from 'svelte';
	import * as Popover from '@ui-kit/core/popover';
	import { StatusMark, type StatusMarkTone } from '@ui-kit/core/status-mark';
	import { ChevronUp } from '@lucide/svelte';

	let {
		tone = null,
		detail = null,
		detailLabel = undefined,
		label = undefined,
		shrink = false,
		segment = undefined,
		busy = false,
		wide = false,
		onpress = undefined,
		children,
	}: {
		/** The state's tone, drawn as a mark before the words; none for a fact that is no state. */
		tone?: StatusMarkTone | null;
		/** What the words open: the segment's detail, handed the function that closes it (an act in it that opens a
		 *  dialog closes it first, so it never stands over the dialog). */
		detail?: Snippet<[close: () => void]> | null;
		/** The detail's name, for the popover's dialog. */
		detailLabel?: string;
		/** The words, as the segment that opens a detail is named: "<detailLabel>: <label>". */
		label?: string;
		/** Whether the segment gives way when the line is too narrow (its words truncated), as one naming a table does. */
		shrink?: boolean;
		/** A name the page finds the segment by, to move the focus to it (`data-status-segment`). */
		segment?: string;
		/** Whether what the segment says is being checked again now (`aria-busy`). */
		busy?: boolean;
		/** Whether the detail sets its own width, as one that opens a second column beside its first does. */
		wide?: boolean;
		/** What pressing the words does, on a segment that leads somewhere rather than opening a detail. */
		onpress?: () => void;
		children: Snippet;
	} = $props();

	let open = $state(false);
	const close = (): void => {
		open = false;
	};

	const SEGMENT = $derived([
		'flex h-full min-w-0 items-center gap-1.5 px-3 whitespace-nowrap',
		shrink ? 'shrink overflow-hidden' : 'shrink-0',
	]);
</script>

{#snippet words()}
	{#if tone}<StatusMark {tone} size="sm" />{/if}
	{@render children()}
{/snippet}

{#if detail}
	<Popover.Root bind:open>
		<Popover.Trigger
			class={[
				SEGMENT,
				'hover:text-foreground focus-visible:ring-ring cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-inset',
			]}
			aria-label={label === undefined ? undefined : `${detailLabel}: ${label}`}
			data-status-segment={segment}
			aria-busy={busy || undefined}
		>
			{@render words()}
			<!-- What says the words open more: the popover opens above the bar. -->
			<ChevronUp class="size-3 shrink-0 opacity-70" aria-hidden="true" />
		</Popover.Trigger>
		<Popover.Content
			side="top"
			align="start"
			aria-label={detailLabel}
			class={[
				'text-muted-foreground flex text-xs',
				wide ? 'w-auto max-w-[calc(100vw-1rem)]' : 'w-96 flex-col gap-2 p-3',
			]}
		>
			{@render detail(close)}
		</Popover.Content>
	</Popover.Root>
{:else if onpress}
	<button
		type="button"
		class={[
			SEGMENT,
			'hover:text-foreground focus-visible:ring-ring cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-inset',
		]}
		aria-label={label}
		data-status-segment={segment}
		onclick={onpress}
	>
		{@render words()}
	</button>
{:else}
	<span class={SEGMENT} data-status-segment={segment} aria-busy={busy || undefined}
		>{@render words()}</span
	>
{/if}
