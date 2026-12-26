<script lang="ts">
	/**
	 * A film's picture, exact to the frame: read from its file and decoded here (path A′, ADR 0045), its sound and its
	 * clock a hidden `<audio>` element playing the same file. A film the browser cannot decode, or whose timeline is
	 * doubted, is shown from a hidden `<video>` element instead, its frames approximate, and the picture says so. Drawn on
	 * the image stage either way, so it zooms and pans, and an app may draw over it.
	 */
	import { ImageStage, type ImageStageContext, type ImageStageFailure } from '@workbench/image';
	import { Spinner } from '@ui-kit/core/spinner';
	import { onMount, untrack, type ComponentProps, type Snippet } from 'svelte';
	import { ElementTransport } from '../transport/element-transport.svelte.ts';
	import type { Playback } from '../transport/playback.svelte.ts';
	import Sound from '../transport/Sound.svelte';
	import type { LinkHolder } from './byte-source.ts';
	import { DecodedTransport } from './decoded-transport.svelte.ts';
	import { openFilm } from './film.ts';

	let {
		playback,
		src,
		link,
		path = $bindable('opening'),
		opensAt = () => 0,
		onready,
		onmediaerror,
		onerror,
		fitPadding = 8,
		children,
		class: className,
		...stage
	}: Pick<
		ComponentProps<typeof ImageStage>,
		| 'canPan'
		| 'fitPadding'
		| 'keyboard'
		| 'label'
		| 'onkey'
		| 'onviewport'
		| 'perfName'
		| 'perfRebuilds'
	> & {
		/** What plays it, which the time line is handed too. */
		playback: Playback;
		/** The film's address, which must answer byte ranges. */
		src: string;
		/** For an address that stops serving: the one that serves now, and a fresh one. Without it, `src` is asked. */
		link?: LinkHolder;
		/** How it plays: being decided, decoded here, or by the element. This component's to say. */
		path?: 'opening' | 'decoded' | 'element';
		/** Where the first frame drawn is, in seconds. */
		opensAt?: () => number;
		/** The stage stands, for what is drawn over the frames, which then calls `playback.transport.shapesLoaded(stage)`
		 *  itself. What it returns runs before the stage goes. */
		onready?: (stage: ImageStageContext) => (() => void) | void;
		/** The element could not play its source; without this the time line says so. */
		onmediaerror?: () => void;
		/** There is no device to draw on, which the stage says itself too. */
		onerror?: (failure: ImageStageFailure) => void;
		/** Drawn over the picture, inside its box. */
		children?: Snippet;
		class?: string;
	} = $props();

	/** Why its frames are approximate: the reason it is not decoded here, in a reader's words, the library's or the
	 *  browser's own words for it (the note's tooltip), and whether the browser has no decoder for its picture at all. */
	interface Approximate {
		reason: string;
		detail: string | null;
		undecodable: boolean;
	}
	type Way =
		| { path: 'opening' }
		| { path: 'decoded'; transport: DecodedTransport }
		| { path: 'element'; transport: ElementTransport; approximate: Approximate };
	let way = $state.raw<Way>({ path: 'opening' });
	const byElement = $derived(way.path === 'element' ? way : null);
	/** The `<video>` element the stage copies its frames from, once it is bound. */
	const video = $derived(
		byElement && playback.media instanceof HTMLVideoElement ? playback.media : null,
	);
	const transport = $derived(way.path === 'opening' ? null : way.transport);

	let gone = false;
	function play(next: Way): void {
		way = next;
		path = next.path;
		playback.transport = next.path === 'opening' ? null : next.transport;
	}
	const playElement = (approximate: Approximate, resumeAt: number | null = null): void =>
		play({
			path: 'element',
			transport: new ElementTransport(playback, 'video', { resumeAt }),
			approximate,
		});

	/** Another address without a `link` is another film; with one, the same film's fresh address, which the decoder asks
	 *  `link` for itself. */
	const film = $derived(link ? null : src);
	$effect(() => {
		const address = film;
		if (address !== null) untrack(() => playback.begin());
		const from: LinkHolder = untrack(() => link) ?? {
			serving: async () => address,
			renew: async () => null,
		};
		let left = false;
		let made: DecodedTransport | null = null;
		void openFilm(from).then(async (opened) => {
			if (left) {
				if (opened.ok) opened.film.dispose();
				return;
			}
			if (!opened.ok) {
				const { reason, detail, undecodable } = opened;
				return playElement({ reason, detail, undecodable });
			}
			const decoded = await DecodedTransport.open(opened.film, playback, (reason, resumeAt) => {
				// Its decoder failed, a read of the file failed, or its frames are larger than this GPU's textures: the element
				// takes it from the frame it was on.
				if (!left) playElement({ reason, detail: null, undecodable: false }, resumeAt);
			});
			if (left) return decoded.close();
			made = decoded;
			play({ path: 'decoded', transport: decoded });
			// The first frame is drawn without waiting on the clock element: the clock is put inside it again once the element
			// has read its media (`open`, asked again by the time line).
			decoded.open(opensAt());
		});
		return () => {
			left = true;
			made?.close();
			if (!gone) untrack(() => play({ path: 'opening' }));
		};
	});
	onMount(() => () => {
		gone = true;
		playback.transport = null;
	});

	function onstage(ready: ImageStageContext): () => void {
		const playing = transport;
		const detach = playing?.attach(ready);
		playback.framed = true;
		const done = onready ? onready(ready) : playing?.shapesLoaded(ready);
		return () => {
			detach?.();
			playback.framed = false;
			done?.();
		};
	}
</script>

<div class={['bg-muted/40 relative', className]} data-testid="video-frame" data-path={way.path}>
	{#if way.path === 'decoded'}
		<Sound {playback} {src} onerror={onmediaerror} data-testid="film-clock" />
	{:else if byElement}
		<video
			bind:this={playback.media}
			bind:currentTime={playback.currentTime}
			ondurationchange={playback.tellLength}
			bind:paused={playback.paused}
			bind:volume={playback.volume}
			bind:muted={playback.muted}
			bind:playbackRate={playback.playbackRate}
			{src}
			crossorigin="anonymous"
			playsinline
			preload="auto"
			class="hidden"
			onseeking={() => playback.transport?.seeking()}
			onseeked={() => byElement.transport.seeked()}
			onloadedmetadata={(e) => byElement.transport.metadata(e.currentTarget)}
			onerror={() => {
				playback.failed = true;
				onmediaerror?.();
			}}
		>
			<track kind="captions" />
		</video>
	{/if}
	{#if way.path === 'decoded' || video}
		<!-- Made again when what plays its frames changes: the decoder's, then the element's once it gave up. -->
		{#key transport}
			<ImageStage
				{...stage}
				{fitPadding}
				{video}
				frames={way.path === 'decoded'}
				controls
				onready={onstage}
				{onerror}
			/>
		{/key}
	{/if}
	{#if way.path === 'decoded' && way.transport.waiting}
		<Spinner
			showLabel
			size="sm"
			label="Decoding the frame…"
			class="bg-card/85 absolute top-2 left-2 z-20 gap-1 rounded-sm px-2 py-1 text-xs"
			data-testid="frame-waiting"
		/>
	{:else if byElement?.transport.noPicture}
		<p
			class="bg-card/85 text-muted-foreground absolute top-2 left-2 z-20 max-w-[80%] rounded-sm px-2 py-1 text-xs"
			role="status"
			data-testid="no-picture"
			title={byElement.approximate.detail}
		>
			This video’s picture cannot be shown in this browser{byElement.approximate.undecodable
				? `: ${byElement.approximate.reason}`
				: ''}. Its sound plays.
		</p>
	{:else if byElement}
		<p
			class="bg-card/85 text-muted-foreground absolute top-2 left-2 z-20 max-w-[80%] rounded-sm px-2 py-1 text-xs"
			role="status"
			data-testid="frames-approximate"
			title={byElement.approximate.detail}
		>
			Frames are approximate for this video: {byElement.approximate.reason}.
		</p>
	{/if}
	{@render children?.()}
</div>
