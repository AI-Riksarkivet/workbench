/**
 * One recording or video being played: its media element's state, how its playhead is moved (`transport`) and the unit it
 * is on. The one object the parts that show it share: the picture of a film (`FilmPicture`, `../film`), the time line
 * (`Timeline`) and an app's own controls. Everything a reader or an app does to the media goes through it, so nothing is
 * kept twice.
 *
 * Make it while a component is being set up: it follows its element from then until that component goes.
 */
import { frameIn } from '@ui-kit/core/element-size';
import { untrack } from 'svelte';
import { clampTo } from '../clock.ts';
import { frameShown, nearestUnit, type TimeBase } from '../time-base.ts';
import { ElementTransport } from './element-transport.svelte.ts';
import type { TransportHost, VideoTransport } from './transport.ts';

/** What an app says of its media, or keeps itself: all but the base has an answer here. */
export type PlaybackOptions = Pick<TransportHost, 'base'> &
	Partial<Pick<TransportHost, 'cursor' | 'setCursor' | 'clamp' | 'declared' | 'stayPaused'>>;

export class Playback implements TransportHost {
	/** The element: `null` until it is in the page. */
	media = $state.raw<HTMLMediaElement | null>(null);
	/** Its clock, in seconds, as often as it tells it. */
	currentTime = $state(0);
	/** The length it states, in seconds. A source being swapped states none until it is read: the last one stands. */
	stated = $state(0);
	paused = $state(true);
	volume = $state(1);
	muted = $state(false);
	playbackRate = $state(1);
	/** How the playhead is moved: null until it is known how the media plays. */
	transport = $state.raw<VideoTransport | null>(null);
	/** How long the recording is, in seconds, which may be longer than its element states (`mediaLength`): the time line's
	 *  to say. Seeks and steps stay within it. */
	length = $state(0);
	/** How many recordings it has begun: what is held of one is let go of when this changes. */
	recording = $state(0);
	/** Whether its element could not play its source; `retry` asks for it again. */
	failed = $state(false);
	/** Told where the playhead is put by a jump or a step, or by a stop (`stopped`): the time line's to show. */
	onplaced: ((seconds: number, stopped?: boolean) => void) | null = null;

	readonly #given: PlaybackOptions;
	/** Whether its frames are drawn on a stage, each of which says the unit the playhead is on; else the clock does. */
	framed = $state(false);
	#frame = $state(0);

	constructor(given: PlaybackOptions) {
		this.#given = given;
		// The element was paused or played, whoever did it: a film's own decoder draws from its clock then, and a pause puts
		// the playhead where it stands.
		$effect(() => {
			const [transport, media, now] = [this.transport, this.media, this.paused];
			if (transport && media) return untrack(() => transport.paused(now));
		});
	}

	/** The unit of the base the playhead is on: the app's own, where it keeps it (`cursor`). */
	get unit(): number {
		const kept = this.#given.cursor?.();
		if (kept !== undefined) return kept;
		if (this.framed) return this.#frame;
		const base = this.base();
		return this.media instanceof HTMLVideoElement
			? frameShown(this.currentTime, this.stated, base)
			: nearestUnit(this.currentTime, base);
	}

	// ── what a transport asks ──
	element(): HTMLMediaElement | null {
		return this.media;
	}
	base(): TimeBase {
		return this.#given.base();
	}
	cursor(): number {
		return this.unit;
	}
	setCursor(unit: number): void {
		if (this.#given.setCursor) this.#given.setCursor(unit);
		else this.#frame = unit;
	}
	clamp(seconds: number): number {
		if (this.#given.clamp) return this.#given.clamp(seconds);
		return clampTo(seconds, this.length);
	}
	declared(): boolean {
		return this.#given.declared?.() ?? true;
	}
	stayPaused(): void {
		this.#given.stayPaused?.();
	}
	placed(seconds: number, stopped?: boolean): void {
		this.onplaced?.(seconds, stopped);
	}

	/** Another recording: nothing the last one said of itself stands, and it does not play on by itself. */
	begin(): void {
		this.recording += 1;
		this.paused = true;
		this.stated = 0;
		this.currentTime = 0;
		this.#frame = 0;
		this.failed = false;
	}

	retry(): void {
		this.failed = false;
		this.media?.load();
	}

	/**
	 * Keeps whether `el` plays and `paused` the same, whichever is changed: a play refused, by the browser or for a source
	 * that cannot be played (`failed`), leaves it paused, which is what is told.
	 */
	readonly inStep = (el: HTMLMediaElement): (() => void) => {
		const told = new AbortController();
		const tell = (): void => void (this.paused = el.paused);
		// `canplay`: another source stops an element without a `pause`.
		for (const type of ['play', 'pause', 'canplay'])
			el.addEventListener(type, tell, { signal: told.signal });
		$effect(() => {
			if (this.paused && !el.paused) el.pause();
			else if (!this.paused && el.paused) el.play().catch(tell);
		});
		return () => told.abort();
	};

	/** The element tells its length. */
	readonly tellLength = ({ currentTarget }: { currentTarget: EventTarget | null }): void => {
		if (currentTarget instanceof HTMLMediaElement && currentTarget.duration > 0)
			this.stated = currentTarget.duration;
	};

	/**
	 * Follows an element of the app's own, which stays where the app has it: `<video {@attach playback.follow} src=…>`.
	 * What is done here is done to it, and what is done to it, by its own controls say, is told here.
	 */
	readonly follow = (el: HTMLMediaElement): (() => void) => {
		const told = new AbortController();
		const on = (types: string, tell: (e: Event) => void): void => {
			for (const type of types.split(' ')) el.addEventListener(type, tell, { signal: told.signal });
		};
		let cancel = (): void => {};
		const time = (): void => {
			cancel();
			this.currentTime = el.currentTime;
			// Its own `timeupdate` comes a few times a second.
			if (!el.paused) cancel = frameIn(el, time);
		};
		const state = (): void => {
			this.paused = el.paused;
			this.volume = el.volume;
			this.muted = el.muted;
			this.playbackRate = el.playbackRate;
		};
		const transport = new ElementTransport(
			this,
			el instanceof HTMLVideoElement ? 'video' : 'audio',
		);
		on('play pause emptied volumechange ratechange', state);
		on('play timeupdate seeked emptied', time);
		on('durationchange', this.tellLength);
		on('seeking', () => transport.seeking());
		on('loadstart', () => {
			this.begin();
			// The app may have asked for it to play already.
			state();
		});
		on('error', () => (this.failed = true));
		if (el.duration > 0) this.stated = el.duration;
		this.failed = el.error !== null;
		state();
		time();
		this.media = el;
		this.transport = transport;
		$effect(() => {
			el.volume = this.volume;
			el.muted = this.muted;
			el.playbackRate = this.playbackRate;
		});
		const rest = this.inStep(el);
		return () => {
			rest();
			told.abort();
			cancel();
			if (this.media !== el) return;
			this.media = null;
			this.transport = null;
		};
	};
}
