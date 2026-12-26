<script lang="ts">
	/** One table's points on a map, and what is selected of them beside it: the items and their statistics. */
	import { AtlasMap, AtlasState, Gallery, httpAtlas, Statistics } from '@workbench/atlas';
	import type { AtlasTool, Identity, MapFacts } from '@workbench/atlas';
	import { X } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { Select } from '@ui-kit/core/select';
	import type { Described } from './described.ts';

	let { space }: { space: Described } = $props();

	const atlas = new AtlasState();
	// svelte-ignore state_referenced_locally (a page is of one table)
	const { shape, name, numbers, pictures } = space;
	const { source, read } = httpAtlas('/atlas', shape);

	let facts = $state.raw<MapFacts | null>(null);
	let mode = $state<AtlasTool>('pan');
	let pressed = $state.raw<{ key: string; name: string } | null>(null);
	const selected = $derived(atlas.selectedIds.size);

	const documentAt = shape.identity.indexOf(shape.document ?? '');
	const nameOf = (identity: Identity): string => identity.join(' · ');
	const pictureOf = (identity: Identity) => {
		const document = String(identity[documentAt]);
		return {
			key: document,
			sign: () =>
				Promise.resolve({ url: `/atlas/picture?document=${encodeURIComponent(document)}` }),
		};
	};
	const spreads = {
		of: name,
		columns: numbers.map((column) => ({ name: column, label: capital(column) })),
		read,
	};

	function capital(word: string): string {
		return (word.charAt(0).toUpperCase() + word.slice(1)).replaceAll('_', ' ');
	}
</script>

<svelte:window
	onkeydown={(event) => {
		if (event.key === 'Escape' && !event.defaultPrevented) atlas.clearSelection();
	}}
/>

<main class="bg-background text-foreground flex h-dvh flex-col text-sm">
	<header class="flex h-12 shrink-0 items-center gap-4 px-4">
		<h1 class="font-medium">{name}</h1>
		{#if facts}
			<p class="text-muted-foreground text-xs tabular-nums">
				{facts.total.toLocaleString()} points
			</p>
			{#if selected > 0}
				<p class="flex items-center gap-1 text-xs tabular-nums">
					{selected.toLocaleString()} selected
					<Button
						variant="ghost"
						size="icon-xs"
						aria-label="Clear the selection"
						title="Clear the selection (Esc)"
						onclick={() => atlas.clearSelection()}><X /></Button
					>
				</p>
			{/if}
			<div class="ml-auto flex items-center gap-1" role="group" aria-label="Tool">
				{#each ['pan', 'lasso'] as const as tool (tool)}
					<Button
						variant={mode === tool ? 'secondary' : 'ghost'}
						size="xs"
						aria-pressed={mode === tool}
						onclick={() => (mode = tool)}>{capital(tool)}</Button
					>
				{/each}
			</div>
			<Select
				value={facts.colouredBy}
				options={[...facts.colours]}
				ariaLabel="Colour by"
				size="xs"
				onValueChange={(next: string) => (atlas.colorBy = next)}
			/>
		{/if}
	</header>
	<div class="flex min-h-0 flex-1 gap-2 px-2 pb-2">
		<section class="bg-card border-border min-w-0 flex-1 overflow-hidden rounded-lg border">
			<AtlasMap
				{source}
				{atlas}
				bind:mode
				active={pressed}
				onpress={({ key, identity }) => (pressed = { key, name: nameOf(identity) })}
				onfacts={(next) => (facts = next)}
			/>
		</section>
		<aside
			class="bg-card border-border flex w-[440px] shrink-0 flex-col overflow-hidden rounded-lg border"
			aria-label="Selection"
		>
			{#if selected === 0}
				<p class="text-muted-foreground m-auto max-w-56 text-center">
					Hold Shift and drag round some points to see what they are.
				</p>
			{:else}
				<h2 class="px-3 pt-2 font-medium">Selection</h2>
				<div class="min-h-0 flex-1">
					<Gallery
						{atlas}
						name={nameOf}
						pictures={pictures ? pictureOf : null}
						active={pressed?.key ?? null}
						onpress={({ key, identity }) => (pressed = { key, name: nameOf(identity) })}
					/>
				</div>
				<div class="border-border max-h-3/5 overflow-auto border-t pt-2">
					<Statistics {atlas} heading={3} numbers={numbers.length > 0 ? spreads : null} />
				</div>
			{/if}
		</aside>
	</div>
</main>
