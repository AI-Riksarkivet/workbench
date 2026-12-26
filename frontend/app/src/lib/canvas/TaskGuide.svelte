<script lang="ts">
	// How to label: the project's instructions, then what each class means with the item that shows it, in one section
	// beside the work and never over it: in the canvas's side panel, and under the Label grid's bar. It opens by itself
	// the first time the person labels in the project, on whichever of the two they start (`guide-read.ts`), takes no
	// focus when it does, and stands closed under its name after that. Long instructions are their first lines until all
	// are asked for, so the classes always follow closely; what holds the section scrolls, never the section. Where
	// neither is said, there is no section.
	import type { Attachment } from 'svelte/attachments';
	import { Button } from '@ui-kit/core/button';
	import { observeSize } from '@ui-kit/core/element-size';
	import { itemHref } from '#lib/item-link.ts';
	import { firstShowing } from './guide-read.ts';
	import { placesOf } from '#lib/labels/class-tree.ts';
	import SidebarSection from './SidebarSection.svelte';
	import type { ClassDef } from './classes.ts';

	let {
		classes,
		colours,
		instructions,
		project,
		me,
		labeling,
		class: className,
	}: {
		/** The classes labelled with: an item's own, as it was sent, or the project's. */
		classes: readonly Pick<
			ClassDef,
			'name' | 'parent' | 'group' | 'meaning' | 'meaningOf' | 'example'
		>[];
		colours: ReadonlyMap<string, string>;
		/** The project's instructions as they are now; empty where it has none. */
		instructions: string;
		project: string;
		/** Who is signed in; null with sign-in off. */
		me: string | null;
		/** Whether there is work here for the person to label now: when the guide opens by itself. */
		labeling: boolean;
		class?: string;
	} = $props();

	/** What a class says itself: one that says nothing means what the class above it does, said there. */
	const own = (c: (typeof classes)[number]): string => (c.meaningOf ? '' : c.meaning);
	const places = $derived(placesOf(classes));
	/** The classes that say something, each under the ones it stands under. */
	const explained = $derived.by(() => {
		const say = classes.filter((c) => own(c) || c.example);
		const lead = new Set(say.flatMap((c) => places.get(c.name)?.path ?? c.name));
		return classes.filter((c) => lead.has(c.name));
	});
	const something = $derived(instructions.trim() !== '' || explained.length > 0);

	let open = $state(false);
	$effect(() => {
		if (!labeling || !something) return;
		void firstShowing(me, project).then((first) => {
			if (first) open = true;
		});
	});

	let whole = $state(false);
	/** Whether the instructions are longer than the lines shown, measured while only those are. */
	let long = $state(false);
	const measured = $derived.by((): Attachment<HTMLElement> => {
		void instructions;
		const cut = !whole;
		return (node) =>
			observeSize(() => {
				if (cut) long = node.scrollHeight > node.clientHeight;
			})(node);
	});
</script>

{#if something}
	<SidebarSection title="How to label" bind:open class={className} data-testid="task-guide">
		<div class="flex flex-col gap-3 px-3 pt-1 pb-3 text-sm">
			{#if instructions.trim()}
				<div class="max-w-prose">
					<p
						class={['break-words whitespace-pre-line', !whole && 'line-clamp-6']}
						data-testid="guide-instructions"
						{@attach measured}
					>
						{instructions.trim()}
					</p>
					{#if long}
						<Button
							variant="link"
							size="xs"
							class="px-0"
							aria-expanded={whole}
							onclick={() => (whole = !whole)}>{whole ? 'Show less' : 'Show all'}</Button
						>
					{/if}
				</div>
			{/if}
			{#if explained.length > 0}
				<dl class="flex max-w-prose flex-col gap-2" data-testid="guide-classes">
					{#each explained as c (c.name)}
						{@const level = (places.get(c.name)?.path.length ?? 1) - 1}
						<div style:padding-left={level > 0 ? `${level * 1.125}rem` : undefined}>
							<dt class="flex items-center gap-2">
								<span
									class="size-2.5 shrink-0 rounded-2xs"
									style:background-color={colours.get(c.name)}
									aria-hidden="true"
								></span>
								<span class="min-w-0 break-words">{c.name}</span>
								{#if c.example}
									<!-- `itemHref` resolves the route id. -->
									<!-- eslint-disable svelte/no-navigation-without-resolve -->
									<a
										class="text-primary ml-auto shrink-0 text-xs underline-offset-2 hover:underline"
										href={itemHref(c.example.dataset, c.example.key)}
										target="_blank"
										rel="noopener"
										aria-label="An example of {c.name}, in a new tab">Example</a
									>
									<!-- eslint-enable svelte/no-navigation-without-resolve -->
								{/if}
							</dt>
							{#if own(c)}
								<dd class="text-muted-foreground pl-4.5 break-words">{own(c)}</dd>
							{/if}
						</div>
					{/each}
				</dl>
			{/if}
		</div>
	</SidebarSection>
{/if}
