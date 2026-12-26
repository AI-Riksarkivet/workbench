<script lang="ts">
	/** The hidden element a recording is heard from, or a film's sound and clock where its frames are decoded here: its
	 *  state is `playback`'s, both ways. */
	import type { Playback } from './playback.svelte.ts';

	let {
		playback,
		src,
		onerror,
		'data-testid': testid,
	}: {
		playback: Playback;
		src: string;
		/** The element could not play its source. */
		onerror?: () => void;
		'data-testid'?: string;
	} = $props();
</script>

<audio
	bind:this={playback.media}
	bind:currentTime={playback.currentTime}
	ondurationchange={playback.tellLength}
	bind:paused={playback.paused}
	bind:volume={playback.volume}
	bind:muted={playback.muted}
	bind:playbackRate={playback.playbackRate}
	{src}
	preload="auto"
	class="hidden"
	data-testid={testid}
	onseeking={() => playback.transport?.seeking()}
	onseeked={() => playback.transport?.seeked?.()}
	onerror={() => {
		playback.failed = true;
		onerror?.();
	}}
></audio>
