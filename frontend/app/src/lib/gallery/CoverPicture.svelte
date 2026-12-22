<script lang="ts">
	// One of the pictures a cover shows, loaded again a few times when its bytes do not come; `onbroken` once it is given
	// up, so the cover closes the gap.
	import { PictureTries } from '#lib/picture-tries.svelte.ts';

	let { src, onbroken }: { src: string | null; onbroken: () => void } = $props();

	const tries = new PictureTries();
</script>

<div class="bg-accent h-full min-w-0 flex-1 overflow-hidden">
	{#if src !== null && tries.shows(src)}
		<img
			{src}
			alt=""
			loading="lazy"
			decoding="async"
			class="animate-in fade-in-0 size-full object-cover object-top transition-transform duration-(--duration-slow) ease-(--ease-ui-out) group-hover:scale-[1.03] motion-reduce:transform-none"
			onerror={() => tries.failed(src, onbroken)}
		/>
	{/if}
</div>
