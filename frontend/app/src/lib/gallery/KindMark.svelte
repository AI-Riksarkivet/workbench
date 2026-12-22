<script lang="ts">
	// A dataset's kind, drawn: what stands on a cover where there is no picture to show. The same drawing for every
	// dataset of a kind, since it says the kind and nothing of the data. Decoration: the card says the kind in words.
	import type { Kind } from './gallery.ts';

	let { kind }: { kind: Exclude<Kind, 'table'> } = $props();

	/** The heights of a sound's bars and the lengths of a text's lines, of 100. */
	const BARS = [
		14, 26, 44, 30, 58, 82, 64, 92, 70, 48, 76, 100, 84, 54, 38, 62, 88, 66, 42, 24, 50, 34, 18, 10,
	];
	const LINES = [
		[100, 92, 97, 60],
		[96, 100, 88, 94, 38],
	];
</script>

<svg viewBox="0 0 160 72" class="h-[4.5rem] w-40" aria-hidden="true">
	{#if kind === 'audio'}
		{#each BARS as height, i (i)}
			<rect
				x={8 + i * 6}
				y={36 - (height * 0.32) / 1}
				width="3"
				height={height * 0.64}
				class={height > 80 ? 'fill-block-4' : height > 45 ? 'fill-block-3' : 'fill-block-2'}
			/>
		{/each}
	{:else if kind === 'video'}
		{#each [0, 1, 2] as frame (frame)}
			<rect
				x={8 + frame * 50}
				y="16"
				width="44"
				height="40"
				class={frame === 1 ? 'fill-block-3' : 'fill-block-2'}
			/>
			{#each [0, 1, 2, 3, 4] as hole (hole)}
				<rect x={9 + frame * 50 + hole * 9.4} y="7" width="4.5" height="4.5" class="fill-block-1" />
				<rect
					x={9 + frame * 50 + hole * 9.4}
					y="60.5"
					width="4.5"
					height="4.5"
					class="fill-block-1"
				/>
			{/each}
		{/each}
		<path d="M74 28 L88 36 L74 44 Z" class="fill-muted" />
	{:else if kind === 'text'}
		{#each LINES as lines, block (block)}
			{#each lines as length, i (i)}
				<rect
					x="20"
					y={6 + block * 32 + i * 7}
					width={length * 1.2}
					height="2.5"
					class={i === 0 ? 'fill-block-4' : 'fill-block-2'}
				/>
			{/each}
		{/each}
	{:else}
		{#each [0, 1, 2] as page (page)}
			<rect
				x={26 + page * 38}
				y="10"
				width="32"
				height="52"
				class={page === 1 ? 'fill-block-3' : 'fill-block-2'}
			/>
			{#each [0, 1, 2, 3, 4] as line (line)}
				<rect
					x={31 + page * 38}
					y={18 + line * 8}
					width={line === 4 ? 12 : 22}
					height="2"
					class="fill-muted"
				/>
			{/each}
		{/each}
	{/if}
</svg>
