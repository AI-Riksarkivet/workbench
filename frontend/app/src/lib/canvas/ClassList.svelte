<script lang="ts">
	// The list a class is chosen from (`class-choice.svelte.ts`): a field that narrows it, and under it each class with its
	// colour, its digit, the first line of what it means (the guide holds the whole) and a link to the item that shows it.
	// Classes under others stand in a tree, its branches opened by their arrow or by Right and Left; what typing finds says
	// beside it the classes it stands under.
	import { ChevronRight, ExternalLink } from '@lucide/svelte';
	import { itemHref } from '#lib/item-link.ts';
	import { Input } from '@ui-kit/core/input';
	import { Kbd } from '@ui-kit/core/kbd';
	import { cn } from '@ui-kit/core/utils';
	import type { ClassChoice, Chosen } from './class-choice.svelte.ts';

	let {
		choice,
		colours,
		current = '',
		onkey = (key) => choice.key(key),
		onpick,
		foot = 'Enter picks',
	}: {
		choice: ClassChoice;
		colours: ReadonlyMap<string, string>;
		/** The class now chosen, marked as such. */
		current?: string;
		/** A key of the list's, where more than the list is to know of it. */
		onkey?: (key: string) => Chosen;
		/** A class was chosen, `beside` with Alt held. */
		onpick: (name: string, beside: boolean) => void;
		/** What the keys do, at the list's foot. */
		foot?: string;
	} = $props();

	const uid = $props.id();
	let input = $state<HTMLInputElement | null>(null);
	let list = $state<HTMLUListElement | null>(null);

	// The field takes the focus once it is drawn, so typing goes to it.
	$effect(() => input?.focus());

	// The row the keys are on stays in view, a branch opened or a walk past the list's edge included.
	$effect(() => {
		void choice.rows;
		list?.children[choice.at]?.scrollIntoView({ block: 'nearest' });
	});

	function chosen(what: Chosen, e: KeyboardEvent | PointerEvent): boolean {
		if (what === null) return false;
		e.preventDefault();
		if (what !== 'moved') onpick(what.name, e.altKey);
		return true;
	}

	function onkeydown(e: KeyboardEvent): void {
		// Typing edits the field itself; every other key is the list's.
		if (e.key.length === 1 && (choice.query !== '' || !/^[1-9]$/.test(e.key))) {
			e.stopPropagation();
			return;
		}
		if (e.key === 'Backspace') {
			e.stopPropagation();
			return;
		}
		if (chosen(onkey(e.key), e)) e.stopPropagation();
	}
</script>

<div class="border-b p-1.5">
	<Input
		bind:ref={input}
		bind:value={choice.query}
		placeholder="Class: type, or press 1–9"
		aria-label="Filter the classes"
		aria-controls="{uid}-list"
		aria-haspopup={choice.tree ? 'tree' : 'listbox'}
		aria-activedescendant={choice.rows[choice.at] ? `${uid}-${choice.at}` : undefined}
		role="combobox"
		aria-expanded="true"
		{onkeydown}
	/>
</div>
<ul
	bind:this={list}
	id="{uid}-list"
	class="max-h-64 overflow-y-auto p-1"
	role={choice.tree ? 'tree' : 'listbox'}
	aria-label={choice.tree ? 'Classes' : undefined}
>
	{#each choice.rows as row, i (row.of.name)}
		{@const c = row.of}
		{@const digit = row.offered ? choice.digits.get(c.name) : undefined}
		<!-- Another's words name it, but where the path beside the class ends in it; in the tree they stand on its row. -->
		{@const meaning =
			!c.meaningOf || (choice.finding && c.meaningOf === c.parent)
				? c.meaning
				: choice.finding
					? `${c.meaningOf}: ${c.meaning}`
					: ''}
		<li
			id="{uid}-{i}"
			role={choice.tree ? 'treeitem' : 'option'}
			aria-selected={i === choice.at}
			aria-level={choice.tree ? row.level + 1 : undefined}
			aria-expanded={row.open ?? undefined}
			class={cn(
				'flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm',
				i === choice.at ? 'bg-accent text-accent-foreground' : 'hover:bg-muted',
			)}
			style:padding-left={row.level > 0 ? `${0.5 + row.level * 1.125}rem` : undefined}
			onpointermove={(e) => {
				// A row the keys scrolled under a pointer that stands still is not pointed at.
				if (e.movementX !== 0 || e.movementY !== 0) choice.reach(c.name);
			}}
			onpointerdown={(e) => chosen(choice.press(row), e)}
		>
			{#if choice.tree}
				<!-- For the pointer: Right and Left do the same. -->
				<span
					class="-ml-1 flex size-4 shrink-0 items-center justify-center"
					aria-hidden="true"
					data-testid={row.open === null ? undefined : 'class-branch'}
					onpointerdown={(e) => {
						if (row.open === null) return;
						e.preventDefault();
						e.stopPropagation();
						choice.toggle(c.name);
					}}
				>
					{#if row.open !== null}
						<ChevronRight
							class={cn(
								'text-muted-foreground size-3.5 transition-transform',
								row.open && 'rotate-90',
							)}
						/>
					{/if}
				</span>
			{/if}
			<span
				class="size-3 shrink-0 rounded-2xs"
				style:background-color={colours.get(c.name) ?? 'var(--muted-foreground)'}
			></span>
			<span class="min-w-0 flex-1">
				<span class="flex min-w-0 items-baseline gap-2">
					<span class={['truncate', row.under && 'shrink-0 max-w-full']}>{c.name}</span>
					{#if row.under}
						<span class="text-muted-foreground min-w-0 truncate text-xs" title={row.under}
							>{row.under}</span
						>
					{/if}
				</span>
				{#if meaning}
					<span
						class="text-muted-foreground block truncate text-xs"
						title={meaning}
						data-testid="class-meaning">{meaning}</span
					>
				{/if}
			</span>
			{#if c.example}
				<!-- For the pointer: the keyboard and a screen reader reach the same link in the side panel's guide. -->
				<!-- `itemHref` resolves the route id. -->
				<!-- eslint-disable svelte/no-navigation-without-resolve -->
				<a
					class="text-muted-foreground hover:text-foreground shrink-0"
					href={itemHref(c.example.dataset, c.example.key)}
					target="_blank"
					rel="noopener"
					tabindex="-1"
					title="See an example of {c.name}, in a new tab"
					onpointerdown={(e) => e.stopPropagation()}><ExternalLink class="size-3.5" /></a
				>
				<!-- eslint-enable svelte/no-navigation-without-resolve -->
			{/if}
			{#if c.name === current}<span class="text-muted-foreground text-xs">current</span>{/if}
			{#if digit !== undefined}<Kbd>{digit}</Kbd>{/if}
		</li>
	{:else}
		<li class="text-muted-foreground px-2 py-1.5 text-sm">
			No class matches “{choice.query}”.
		</li>
	{/each}
</ul>
<p class="text-muted-foreground border-t px-2 py-1 text-xs">
	{foot}{choice.tree ? ' · → opens' : ''}
</p>
