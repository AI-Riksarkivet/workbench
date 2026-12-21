<script lang="ts">
	/**
	 * Where a topic treemap is, as its panel's Scope: the path from the root, each step a way back up, and Show results
	 * for the branch shown, unless a topic is already chosen (its chip says so). The drill is the panel's, bound here and
	 * in the treemap (`topic-treemap.svelte`). Where the line is narrow the levels above fold behind one ellipsis menu
	 * (the design system's breadcrumb ellipsis), so the level shown is the one the path keeps whole; only past that is
	 * its own name cut.
	 */
	import { ArrowRight } from '@lucide/svelte';
	import { tick } from 'svelte';
	import { Button } from '@ui-kit/core';
	import * as Breadcrumb from '@ui-kit/core/breadcrumb';
	import * as DropdownMenu from '@ui-kit/core/dropdown-menu';
	import type { TopicNode } from '@workbench/explorer-api';
	import FitItem from '#lib/dock/FitItem.svelte';
	import FitTip from '#lib/dock/FitTip.svelte';
	import { treePath } from './tree-view.ts';

	let {
		hierarchy,
		noiseLabel,
		chosen = false,
		drill = $bindable(),
		onShowResults,
	}: {
		hierarchy: TopicNode;
		noiseLabel: string;
		/** A topic is chosen: Show results would say what its chip says. */
		chosen?: boolean;
		drill: string[];
		onShowResults: (name: string, node: TopicNode) => void;
	} = $props();

	const path = $derived(treePath(hierarchy, drill));
	const current = $derived(path.at(-1) ?? hierarchy);
	const steps = $derived(path.map((node, depth) => ({ node, depth })));
	/** The levels above the one shown, which fold behind the ellipsis. */
	const above = $derived(steps.slice(0, -1));
	let nav = $state<HTMLElement | null>(null);

	/**
	 * Go up to `depth`. A level chosen from the menu that leaves none above unmounts the ellipsis and its menu with the
	 * item the focus was on: the focus goes to the path instead.
	 */
	function upTo(depth: number): void {
		drill = drill.slice(0, depth);
		if (above.length === 0) void tick().then(() => nav?.focus());
	}
</script>

{#snippet step(node: TopicNode, depth: number, long: boolean)}
	{#if depth === path.length - 1}
		<Breadcrumb.Item class="min-w-0 shrink" data-fit-long={long || undefined}>
			<Breadcrumb.Page class="px-1" title={node.name}>{node.name}</Breadcrumb.Page>
		</Breadcrumb.Item>
	{:else}
		<Breadcrumb.Item class="min-w-0 shrink-[8]" data-fit-long={long || undefined}>
			<Button
				variant="ghost"
				size="xs"
				class="text-muted-foreground min-w-0 shrink"
				title={node.name}
				onclick={() => (drill = drill.slice(0, depth))}
			>
				<span class="truncate">{node.name}</span>
			</Button>
		</Breadcrumb.Item>
	{/if}
{/snippet}

<FitItem
	id="tree-path"
	steps={above.length > 0 ? 'short:2,truncate:6:96' : 'truncate:6:96'}
	class="min-w-0"
>
	<Breadcrumb.Root bind:ref={nav} class="min-w-0" aria-label="Where in the tree" tabindex={-1}>
		<Breadcrumb.List class="flex-nowrap gap-1">
			{#if above.length > 0}
				<!-- Folded: every level above is one press away. -->
				<Breadcrumb.Item class="shrink-0" data-fit-short>
					<DropdownMenu.Root>
						<DropdownMenu.Trigger>
							{#snippet child({ props })}
								<Breadcrumb.Ellipsis {...props} label="Show the levels above" />
							{/snippet}
						</DropdownMenu.Trigger>
						<DropdownMenu.Content class="min-w-40" side="bottom" align="start">
							{#each above as level (level.depth)}
								<DropdownMenu.Item onSelect={() => upTo(level.depth)}
									>{level.node.name}</DropdownMenu.Item
								>
							{/each}
						</DropdownMenu.Content>
					</DropdownMenu.Root>
				</Breadcrumb.Item>
				<Breadcrumb.Separator data-fit-short />
			{/if}
			{#each steps as s, i (s.depth)}
				{#if i > 0}<Breadcrumb.Separator data-fit-long />{/if}
				{@render step(s.node, s.depth, i < steps.length - 1)}
			{/each}
		</Breadcrumb.List>
	</Breadcrumb.Root>
</FitItem>
{#if !chosen && path.length > 1 && current.name !== noiseLabel}
	<FitItem id="tree-show" steps="icon:1">
		<FitTip tip="Show the results of {current.name}">
			{#snippet control(props)}
				<Button
					{...props}
					variant="ghost"
					size="xs"
					aria-label="Show results"
					onclick={() => onShowResults(current.name, current)}
				>
					<span data-fit-word>Show results</span>
					<ArrowRight />
				</Button>
			{/snippet}
		</FitTip>
	</FitItem>
{/if}
