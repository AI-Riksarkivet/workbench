<script lang="ts">
	/**
	 * Every panel of a dataset's dock is drawn in this one frame (the glossary's Panel, Panel footer): its heading for the
	 * page's outline, one toolbar, the panel's body, and one footer line.
	 *
	 * The toolbar is one line (two where the panel's search takes a row of its own, `scopeRow`), whatever the panel's
	 * width: its groups are drawn in ONE order, search or scope, filters, view, more, each named, and More is one menu
	 * holding what is asked for less (refreshing, saved searches, settings, help). It is a named group, not a WAI-ARIA
	 * toolbar: the design system offers no roving focus, so each control is its own tab stop. A toolbar that would hold
	 * More alone shows its entries in its place.
	 *
	 * It is quiet, so that what stands out is what the panel shows: no line but where the body is cut (`cut-lines`,
	 * `app.css`), every edge on the one the tab's title stands on, the groups told apart by the space between them, and a
	 * footer in the muted ink that says how long a read took only where it was slow, which leads to the page's Load times.
	 *
	 * Every line fits its width by measurement (`fit.ts`, `fit.svelte.ts`): what an item gives up, and when, is declared
	 * by the item (`FitItem`), and the row gives up the least it must, restoring it when there is room. The footer's
	 * fields are data, worded once (`panel-footer.ts`): the action takes its short words first, then the time goes, then
	 * what was left out folds to a mark that keeps its tooltip; the count gives way last, cut with its whole text as its
	 * tooltip. The count is a polite live region, announced once what it counts has settled. A panel with nothing to say
	 * has no footer. The body fills exactly the height between the two, so a canvas in it is never under either.
	 *
	 * Menus, popovers and tooltips opened in the panel open in the document the panel is drawn in, so a popped-out panel's
	 * open in its own window (bits-ui's portal target, `BitsConfig`).
	 */
	import type { Snippet } from 'svelte';
	import type { Attachment } from 'svelte/attachments';
	import { BitsConfig } from 'bits-ui';
	import { Ellipsis, Info } from '@lucide/svelte';
	import { buttonVariants } from '@ui-kit/core/button';
	import * as Popover from '@ui-kit/core/popover';
	import * as Tooltip from '@ui-kit/core/tooltip';
	import { inItsWindow } from '#lib/shell/popouts.svelte.ts';
	import { slowTime, type FooterFields } from './panel-footer.ts';
	import FitItem from './FitItem.svelte';
	import FitTip from './FitTip.svelte';
	import SlowLoad from './SlowLoad.svelte';
	import { FitState, fitRow, provideFit } from './fit.svelte.ts';

	let {
		name,
		scopeLabel = 'Scope',
		scopeRow = false,
		scope,
		filters,
		modes,
		more,
		footer,
		controls,
		action,
		fit = new FitState(),
		keys,
		children,
	}: {
		/** The panel's name: its heading, and the names of its toolbar and footer. */
		name: string;
		/** What the first slot holds, for its group's name: a search, or the scope the panel shows. */
		scopeLabel?: 'Search' | 'Scope';
		/** The first slot is a row of its own above the rest (a search box). */
		scopeRow?: boolean;
		scope?: Snippet;
		filters?: Snippet;
		modes?: Snippet;
		/** What the More menu holds, a column of the panel's less used controls. */
		more?: Snippet;
		footer?: FooterFields;
		/** Beside the count: the controls that turn what is counted (paging). */
		controls?: Snippet;
		/** The one action on what is listed or selected. */
		action?: Snippet;
		/** How far each item of its rows has given way (`fit.svelte.ts`): a panel that draws folded items itself (in More,
		 *  in a popover) hands its own in to read it. */
		fit?: FitState;
		/** Hears the keys pressed anywhere in the panel. */
		keys?: Attachment<HTMLElement>;
		children: Snippet;
	} = $props();

	const id = $props.id();
	// The items drawn in the frame (its slots, rendered here) read their steps from it.
	// svelte-ignore state_referenced_locally
	provideFit(fit);
	let section = $state<HTMLElement | null>(null);
	let moreEl = $state<HTMLElement | null>(null);
	/** The document the panel is drawn in: the page's, or its popout window's. */
	const portalTo = $derived(section?.ownerDocument.body ?? 'body');

	const tools = $derived(
		[
			{ key: 'filters', label: 'Filters', snippet: filters },
			{ key: 'modes', label: 'View', snippet: modes },
		].filter((slot): slot is { key: string; label: string; snippet: Snippet } => !!slot.snippet),
	);
	const notes = $derived(footer?.notes ?? []);
	const slow = $derived(slowTime(footer?.ms ?? null) !== null);
	const said = $derived(
		!!footer?.shown || !!footer?.cut || notes.length > 0 || !!action || !!controls,
	);
	const hasToolbar = $derived(!!scope || tools.length > 0 || !!more);
	/** Nothing but More: its entries are drawn in the toolbar itself. */
	const moreAlone = $derived(!!more && !scope && tools.length === 0);
</script>

{#snippet group(key: string, label: string, body: Snippet)}
	<!-- What gives way in a group is its items' to say (`FitItem`); the scope and the filters may shrink to their items'
	     floors, and one with no item that is cut, as the rest, keeps its size: shrunk, it would lie under the next. -->
	<div
		role="group"
		aria-label={label}
		class={[
			'flex min-w-0 items-center gap-1',
			key === 'scope' && scopeRow
				? 'flex-1'
				: key === 'scope' || key === 'filters'
					? 'shrink not-has-[[data-fit*=truncate]]:shrink-0'
					: 'shrink-0',
		]}
	>
		{@render body()}
	</div>
{/snippet}

<BitsConfig defaultPortalTo={portalTo}>
	<section
		bind:this={section}
		class="@container flex h-full min-h-0 flex-col"
		aria-labelledby="panel-{id}"
		{@attach inItsWindow}
		{@attach keys}
	>
		<h2 id="panel-{id}" class="sr-only">{name}</h2>
		{#if hasToolbar}
			<div
				role="group"
				aria-label="{name} tools"
				class="tools flex shrink-0 flex-col gap-1 px-3 pb-1.5 text-xs"
			>
				{#if scope && scopeRow}
					<div class="flex min-w-0 items-center" {@attach fitRow(fit)}>
						{@render group('scope', scopeLabel, scope)}
					</div>
				{/if}
				<div class="flex h-7 min-w-0 items-center gap-3" {@attach fitRow(fit)}>
					{#if scope && !scopeRow}
						{@render group('scope', scopeLabel, scope)}
					{/if}
					{#each tools as slot (slot.key)}
						{@render group(slot.key, slot.label, slot.snippet)}
					{/each}
					{#if more && moreAlone}
						<div role="group" aria-label="More" class="ml-auto flex shrink-0 items-center gap-1">
							{@render more()}
						</div>
					{:else if more}
						<div role="group" aria-label="More" class="ml-auto flex shrink-0 items-center">
							<Popover.Root>
								<!-- Its mark says as much as its word, which is so among the first to go. -->
								<FitItem id="more" steps="icon:1">
									<FitTip tip="More of {name}">
										{#snippet control(props)}
											<Popover.Trigger
												{...props}
												class={buttonVariants({ variant: 'ghost', size: 'xs' })}
												aria-label="More"
											>
												<Ellipsis /><span data-fit-word>More</span>
											</Popover.Trigger>
										{/snippet}
									</FitTip>
								</FitItem>
								<!-- Opened, the menu itself takes the focus, and Tab reaches its entries: its first entry focused at
								     once would open that entry's tooltip, a gated action's reason, unasked. -->
								<Popover.Content
									bind:ref={moreEl}
									tabindex={-1}
									onOpenAutoFocus={(event) => {
										event.preventDefault();
										moreEl?.focus();
									}}
									class="flex w-auto min-w-44 flex-col items-stretch gap-0.5 p-1 text-xs [&>*]:justify-start"
									aria-label="More of {name}"
								>
									{@render more()}
								</Popover.Content>
							</Popover.Root>
						</div>
					{/if}
				</div>
			</div>
		{/if}

		<div class="cut-lines min-h-0 flex-1 overflow-auto">
			{@render children()}
		</div>

		{#if said}
			<footer
				role="group"
				aria-label="{name} footer"
				class="text-muted-foreground flex h-8 shrink-0 items-center gap-3 overflow-hidden px-3 text-xs"
				{@attach fitRow(fit)}
			>
				<!-- The count: announced once it has settled (`aria-busy` while what it counts is arriving), cut last. -->
				<FitItem id="footer-count" steps="truncate:9:48" class="flex-[0_1_auto]">
					<span
						role="status"
						aria-busy={footer?.settling ? 'true' : 'false'}
						class="min-w-0 truncate tabular-nums"
						title={footer?.shown ?? undefined}>{footer?.shown ?? ''}</span
					>
				</FitItem>
				{#if controls}
					<!-- Hidden while it holds nothing, so an empty slot takes no gap from the line. -->
					<span class="flex shrink-0 items-center gap-1 not-has-[*]:hidden"
						>{@render controls()}</span
					>
				{/if}
				{#if footer?.cut || notes.length > 0}
					{@const cut = footer?.cut ?? null}
					<FitItem
						id="footer-cut"
						steps={cut ? 'icon:3,truncate:8:16' : ''}
						class="flex-[0_4_auto]"
					>
						<Tooltip.Provider>
							<Tooltip.Root>
								<!-- What was left out, in a few words that fold to a mark; its whole account, and the notes that are
								     not something left out, in the tooltip. -->
								<Tooltip.Trigger
									class="focus-visible:ring-ring/50 flex min-w-0 items-center gap-1 rounded-sm outline-none focus-visible:ring-2"
									aria-label={cut ? cut.text : 'Note'}
								>
									<Info class="size-3.5 shrink-0" aria-hidden="true" />
									{#if cut}
										<span class="truncate" data-fit-word>{cut.text}</span>
									{/if}
								</Tooltip.Trigger>
								<Tooltip.Content class="flex max-w-sm flex-col gap-1 text-xs">
									{#if cut}<p>{cut.detail}</p>{/if}
									{#each notes as note (note)}<p>{note}</p>{/each}
								</Tooltip.Content>
							</Tooltip.Root>
						</Tooltip.Provider>
					</FitItem>
				{/if}
				{#if slow}
					<FitItem id="footer-time" steps="hide:2"><SlowLoad ms={footer?.ms ?? null} /></FitItem>
				{/if}
				{#if action}
					<FitItem id="footer-action" steps="short:1" class="ml-auto">{@render action()}</FitItem>
				{/if}
			</footer>
		{/if}
	</section>
</BitsConfig>

<style>
	/* A tab bar over the panel keeps the tools off its edge; maximized, or in a window of its own, it has none. */
	.tools {
		padding-top: 0.5rem;
	}
	:global(.horizon-layout-tabgroup) .tools {
		padding-top: 0;
	}
	/* What a fitted row's items give up (`FitItem`, `fit.ts`): an item gone is drawn elsewhere or not at all; an iconic
	   one keeps its icon; a shortened one its short words. A short wording is drawn only where its item took the step. */
	:global([data-fit-gone]) {
		display: none !important;
	}
	:global([data-fit-iconic] [data-fit-word]) {
		display: none;
	}
	/* A tool whose icon stands alone is as wide as it is high, as one that never had a word is. */
	.tools :global([data-fit-iconic] button:has(> [data-fit-word]:last-child)) {
		aspect-ratio: 1;
		padding-inline: 0;
	}
	:global([data-fit-shortened] [data-fit-long]) {
		display: none;
	}
	:global([data-fit-short]) {
		display: none;
	}
	:global([data-fit-shortened] [data-fit-short]) {
		display: revert;
	}
</style>
