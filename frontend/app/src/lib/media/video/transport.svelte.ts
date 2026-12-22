/**
 * How a labeling canvas plays a video or a recording and moves its playhead: ONE interface (`VideoTransport`) over the
 * two ways its frames reach the image stage.
 *
 * - **Decoded** (`DecodedTransport`, path A′, ADR 0045): the app's own decoder draws every frame (`FilmPlayer`), and a
 *   hidden `<audio>` element playing the same file is the sound and the clock. Paused, the playhead is a frame of the
 *   file's own table: a step goes to the frame beside it, a seek to the frame the time falls in, and the element's clock
 *   is put inside the frame reached, so the sound is there and playing again starts on it. Playing, the clock names the
 *   frame each animation frame. A pause shows the frame being heard, never one before the frame shown.
 * - **The element's** (`ElementTransport`): a `<video>` element presents its frames and the stage copies each one, for a
 *   file the app's decoder does not take (its frames then approximate); and a recording's `<audio>`, which has no frame.
 *
 * Either way, a press on the frame that begins a shape, or takes a handle of one, while it plays stops it on the frame
 * the press was made on (`holdFrame`): the shape is saved on the frame it was drawn over, not on one playback reached
 * before the pointer was let go.
 */
import { frameIn } from '#lib/element-size.ts';
import type { FrameMeter } from '#lib/gpu/frame.ts';
import type { ImageView } from '#lib/media/image/ImageView.ts';
import { seekThrough } from '#lib/media/time/seek.ts';
import {
	nearestUnit,
	secondsOf,
	unitAt,
	unitMiddle,
	type TimeBase,
} from '#lib/media/time/time-base.ts';
import type { Film } from './film.ts';
import type { Frame } from './frames.ts';
import { FilmPlayer, type PlayerOptions } from './player.svelte.ts';
import { outputLatency } from './sound.ts';

/** Whether this build keeps the browser suite's readings of a film (`test-hooks.ts`): a production build keeps none, and
 *  carries none of their code. */
const READINGS = import.meta.env.DEV || import.meta.env.MODE === 'e2e';

/** What a transport asks of the canvas that holds it. */
export interface TransportHost {
	/** The media element bound now: the decoded path's `<audio>`, else the `<video>` or the recording's `<audio>`. */
	element(): HTMLMediaElement | null;
	/** The item's time base, which the playhead is counted in. */
	base(): TimeBase;
	/** The unit the playhead is on. */
	cursor(): number;
	/** Move the playhead, which the shapes are drawn at, to `unit`. */
	setCursor(unit: number): void;
	/** `seconds` within the recording, as far as its length is known. */
	clamp(seconds: number): number;
	/** Whether the item's dataset declares its time base: on the element's path a step has no frame to go to without it. */
	declared(): boolean;
	/** A source being renewed is paused by the browser: it must not play on once it is back. */
	stayPaused(): void;
	/** The person put the playhead at `seconds`, by a jump or a step, or is where playing left it (`stopped`): the time line
	 *  shows it there. Where an item opens is the holder's own word (`VideoTransport.open`) and is not told back. */
	placed(seconds: number, stopped?: boolean): void;
}

/** The stage a video's frames are drawn on, with the readout's meter. */
interface TransportStage {
	image: ImageView;
	meter: FrameMeter | null;
}

export interface VideoTransport {
	/** Where the playhead is drawn while playing, in seconds, read once an animation frame by the strip: the moment the
	 *  frame drawn is at. */
	moment(): number;
	/** The unit `[` and `]` mark at, the element's clock at `seconds`: the frame being reached or shown, else the unit
	 *  the clock is in. */
	markUnit(seconds: number): number;
	/** Go to `seconds`, within the recording. */
	seek(seconds: number): void;
	/** Go `seconds` on from where the playhead is, or is on its way to (back, where negative), so that quick presses of a
	 *  key add up. */
	skip(seconds: number): void;
	/** Go to unit `unit` of the item's base. */
	seekUnit(unit: number): void;
	/** Step `n` frames from the one the playhead is on. */
	step(n: number): void;
	/** Play from where the playhead is, or is on its way to. */
	play(): void;
	/** A gesture on the frame begins: playing stops on the frame shown. */
	holdFrame(): void;
	/** The element has read its media: the playhead opens at `seconds` (where the tab left it, or the part's start). */
	open(seconds: number | null): void;
	/** The element was paused or played: what is undone when it changes again. */
	paused(paused: boolean): (() => void) | undefined;
	/** The element's clock was sent somewhere, whoever sent it (its `seeking`). */
	seeking(): void;
	/** Draw on `stage` from now; what is returned lets it go. */
	attach(stage: TransportStage): () => void;
	/** The shapes over the stage are loaded: the frame shown is drawn and the playhead put on it. */
	shapesLoaded(stage: TransportStage): void;
}

/** `el` played, as a key or a button asked. A play that a pause then interrupts (the person's own, a held frame, or the
 *  browser's when the source fails) is rejected with an `AbortError` that is nobody's to hear; any other refusal is the
 *  browser's and is left to surface. */
function start(el: HTMLMediaElement): void {
	el.play().catch((err: unknown) => {
		if (!(err instanceof DOMException && err.name === 'AbortError')) throw err;
	});
}

/** The app's own decoder's frames, on the hidden `<audio>` element's clock. */
export class DecodedTransport implements VideoTransport {
	readonly player: FilmPlayer;
	readonly #host: TransportHost;
	/** Whether the person has stepped, sought or played: the playhead is theirs, not where the item opened. */
	#moved = false;
	/** Whether it has played since it was last paused: a pause then lands on the frame being heard. */
	#playedSince = false;
	/** A press that holds the frame shown paused it (`holdFrame`): the pause stays on that frame. */
	#pauseOnShown = false;
	/** The latest jump made while paused, or the opening's, until its frame is found: only then is the element's clock put
	 *  there. */
	#goingTo: { readonly seconds: number } | null = null;
	/** Where the element's clock was last sent, until a frame is drawn after it: the frame shown is of before that. */
	#sentTo: number | null = null;
	#closed = false;

	/** A film's transport, its readings taken in a build for the suite or for development. `onFail` is told why the
	 *  decoder gave the film up after it opened, and where the element's path is to open: inside the frame it was on.
	 *  The transport is closed by then. */
	static async open(
		film: Film,
		host: TransportHost,
		onFail: (reason: string, resumeAt: number | null) => void,
	): Promise<DecodedTransport> {
		const watched = READINGS ? (await import('./test-hooks.ts')).readings() : {};
		return new DecodedTransport(film, host, onFail, watched);
	}

	private constructor(
		film: Film,
		host: TransportHost,
		onFail: (reason: string, resumeAt: number | null) => void,
		watched: Omit<PlayerOptions, 'onFail'>,
	) {
		this.#host = host;
		this.player = new FilmPlayer(film, {
			...watched,
			// The element is in the window the film is shown in: a popped-out Player's frames are that window's.
			frames: (callback) => frameIn(host.element(), callback),
			// Said from inside the decoder's or the player's own call: the player is closed once that call has returned.
			onFail: (reason, at) =>
				queueMicrotask(() => {
					if (this.#closed) return;
					const resumeAt = at ? this.player.inside(at) : (host.element()?.currentTime ?? null);
					this.close();
					onFail(reason, resumeAt);
				}),
		});
	}

	/** A frame is being reached and has been for a while: the stage says so. */
	get waiting(): boolean {
		return this.player.waiting;
	}

	/** The unit of the item's base a frame of the film is on: the one whose start is nearest the frame's start. */
	#unitOf(frame: Frame): number {
		return this.player.unitOf(frame, this.#host.base());
	}

	/** A frame reached, by `jump` where one led to it, or where playing left it (`stopped`): the element's clock is put
	 *  inside it, so its sound is there and playing again starts on it. The playhead is on it, unless a later jump is on
	 *  its way elsewhere already. */
	#land(
		frame: Frame | null,
		{ jump = null, stopped = false }: { jump?: object | null; stopped?: boolean } = {},
	): void {
		const el = this.#host.element();
		if (!frame || !el || this.#closed) return;
		if (jump !== null && this.#goingTo === jump) this.#goingTo = null;
		const t = this.player.inside(frame);
		if (this.#goingTo === null) this.#placed(t, stopped);
		// Already there (or seeking there): another seek to the same moment is no news, and Chromium 159 left an element
		// asked to seek again and again while it read its media seeking for good, measured in the suite.
		if (el.currentTime !== t) seekThrough(el, t);
	}

	/** The holder is told of what the person did alone: where the item opens is its own word. */
	#placed(seconds: number, stopped = false): void {
		if (this.#moved) this.#host.placed(seconds, stopped);
	}

	/** Paused, a jump to `seconds`, whose frame `found` answers. */
	#goTo(seconds: number, found: Promise<Frame | null>): void {
		const jump = { seconds };
		this.#goingTo = jump;
		this.#placed(seconds);
		void found.then((frame) => {
			// No frame there could be read: the playhead is on the frame shown still.
			if (frame === null && this.#goingTo === jump) this.#goingTo = null;
			// Played meanwhile (`#toJump`), the clock is the element's again.
			if (this.#goingTo !== null) this.#land(frame, { jump });
		});
	}

	/** Playing starts from where a jump still being reached goes. */
	#toJump(el: HTMLMediaElement): void {
		const jump = this.#goingTo;
		this.#goingTo = null;
		if (jump !== null) seekThrough(el, jump.seconds);
	}

	moment(): number {
		return this.player.moment ?? this.#host.element()?.currentTime ?? 0;
	}

	markUnit(seconds: number): number {
		const at = this.player.current;
		return at && this.#goingTo === null
			? this.#unitOf(at)
			: unitAt(this.#goingTo?.seconds ?? seconds, this.#host.base());
	}

	seek(seconds: number): void {
		const el = this.#host.element();
		if (!el) return;
		this.#moved = true;
		// Paused, the frame the time falls in is reached, and the element's clock put inside it; playing, the element's
		// clock is moved and names the frame.
		if (el.paused) return this.#goTo(seconds, this.player.seek(seconds));
		seekThrough(el, seconds);
		this.#placed(seconds);
	}

	skip(seconds: number): void {
		const from = this.#goingTo?.seconds ?? this.#host.element()?.currentTime ?? 0;
		this.seek(this.#host.clamp(from + seconds));
	}

	seekUnit(unit: number): void {
		const base = this.#host.base();
		const seconds = this.#host.clamp(unitMiddle(unit, base));
		if (!this.#host.element()?.paused) return this.seek(seconds);
		// Paused, the frame whose own unit it is (the inverse of `#unitOf`).
		this.#moved = true;
		this.#goTo(seconds, this.player.seekUnit(unit, base));
	}

	step(n: number): void {
		const el = this.#host.element();
		if (!el) return;
		this.#moved = true;
		// A step is to the frame beside the one shown in the file's own table, whatever its time.
		this.#host.stayPaused();
		el.pause();
		void this.player.step(n).then((frame) => this.#land(frame));
	}

	play(): void {
		const el = this.#host.element();
		if (!el) return;
		this.#toJump(el);
		start(el);
	}

	holdFrame(): void {
		this.#host.stayPaused();
		const el = this.#host.element();
		if (!el || el.paused || el.ended) return;
		// The frame drawn is the playhead already: pausing keeps it, and the clock is put inside it.
		this.#pauseOnShown = true;
		el.pause();
	}

	open(seconds: number | null): void {
		// Playing already, it plays from where it was to open (`paused`).
		if (this.#host.element()?.paused === false) return;
		// Where the person stepped or sought to already stays: a jump still being reached puts the element's clock there
		// itself, and a frame reached has it put inside it again now. Else the playhead opens where it was asked to.
		const reached = this.player.current;
		if (this.#moved && (reached || this.#goingTo !== null)) {
			if (this.#goingTo === null) this.#land(reached);
			return;
		}
		this.#goTo(seconds ?? 0, this.player.seek(seconds ?? 0));
	}

	paused(paused: boolean): (() => void) | undefined {
		const el = this.#host.element();
		if (!el) return undefined;
		const p = this.player;
		// Slowed or hurried speech keeps its pitch: how a transcriber listens (the browser's default, stated here).
		el.preservesPitch = true;
		if (paused) {
			// The frame being heard is shown (decoded if it is not held), never one before the frame shown, or before where
			// the clock was sent since that one was drawn, and the element's clock is put inside it: the sound never goes back
			// to a frame the person did not see. The latency is wall time: the film moves through `playbackRate` seconds of it
			// each second.
			const shown = p.shown;
			const heard = el.currentTime - p.latency * el.playbackRate;
			const least = this.#sentTo ?? (shown ? p.secondsOf(shown) : 0);
			const onShown = this.#pauseOnShown || !this.#playedSince;
			p.pause();
			this.#playedSince = false;
			this.#pauseOnShown = false;
			if (onShown) this.#land(shown, { stopped: true });
			else
				void p.seek(Math.max(heard, least)).then((frame) => this.#land(frame, { stopped: true }));
			return undefined;
		}
		this.#toJump(el);
		p.play(el.currentTime, performance.now(), el.playbackRate, outputLatency());
		this.#playedSince = true;
		this.#moved = true;
		// The element's own window's frames: a popped-out Player is paced by its window, not the page's.
		let cancel = frameIn(el, function each(now: number) {
			// The element paused before its holder heard of it: the frame shown stays, no frame after it is drawn.
			if (!el.paused) p.frame(now, el.currentTime, el.playbackRate);
			cancel = frameIn(el, each);
		});
		return () => cancel();
	}

	seeking(): void {
		this.#sentTo = this.#host.element()?.currentTime ?? null;
	}

	attach({ image }: TransportStage): () => void {
		// Each frame drawn is the playhead the shapes are drawn at, in one render of the stage.
		return this.player.attach(image, (frame) => {
			this.#sentTo = null;
			image.showFrame(() => this.#host.setCursor(this.#unitOf(frame)));
		});
	}

	shapesLoaded({ image }: TransportStage): void {
		const shown = this.player.shown;
		this.#host.setCursor(
			shown
				? this.#unitOf(shown)
				: unitAt(this.#host.element()?.currentTime ?? 0, this.#host.base()),
		);
		image.showFrame();
	}

	close(): void {
		this.#closed = true;
		this.player.close();
	}
}

/** How far inside a frame a seek that holds it lands: a seek to the frame's own time can round to the frame before
 *  it, and the shortest frame the step is measured from is 4 ms. */
const INTO_FRAME = 0.001;

/** The element's own frames: a `<video>` element's, copied to the stage as it presents them, or a recording's `<audio>`,
 *  which has none. Every time is the element's clock. */
export class ElementTransport implements VideoTransport {
	readonly #host: TransportHost;
	readonly #kind: 'audio' | 'video';
	/** Where the element opens, after the app's decoder gave the video up: the frame it was on. */
	#resumeAt: number | null;
	readonly #resumes: boolean;
	#stage: TransportStage | null = null;
	/** The time of the frame playback was stopped on for a gesture, until the seek that holds it has landed. */
	#heldFrame: number | null = null;
	/** Whether it has played since it was last paused: the pause an element opens with puts the playhead nowhere. */
	#playedSince = false;
	/** The element read the file and found no picture it can show (its `videoWidth` is 0): only its sound plays. */
	noPicture = $state(false);

	constructor(
		host: TransportHost,
		kind: 'audio' | 'video',
		{ resumeAt = null }: { resumeAt?: number | null } = {},
	) {
		this.#host = host;
		this.#kind = kind;
		this.#resumeAt = resumeAt;
		this.#resumes = resumeAt !== null;
	}

	moment(): number {
		return this.#host.element()?.currentTime ?? 0;
	}

	markUnit(seconds: number): number {
		return unitAt(seconds, this.#host.base());
	}

	seek(seconds: number): void {
		const el = this.#host.element();
		if (!el) return;
		seekThrough(el, seconds);
		this.#host.placed(seconds);
	}

	/** From the element's own clock, which a seek moves at once. */
	skip(seconds: number): void {
		this.seek(this.#host.clamp(this.moment() + seconds));
	}

	/** A frame's middle on a video, so the element shows that frame whatever it rounds the time to; a sample's own moment
	 *  on a recording. */
	seekUnit(unit: number): void {
		const base = this.#host.base();
		this.seek(
			this.#host.clamp(this.#kind === 'video' ? unitMiddle(unit, base) : secondsOf(unit, base)),
		);
	}

	/** To the middle of the frame `n` on from the one the playhead is on. A video whose dataset declares no frame rate has
	 *  no frame to step to. */
	step(n: number): void {
		const el = this.#host.element();
		if (!el || !this.#host.declared()) return;
		this.#host.stayPaused();
		el.pause();
		this.seekUnit(Math.max(0, this.#host.cursor() + n));
	}

	play(): void {
		const el = this.#host.element();
		if (el) start(el);
	}

	/** Playback stops on the frame the press was made on. The element's own time has run on past the frame it presented
	 *  last, so it is put back inside that frame, and the playhead stays that frame's own time. A frame the element
	 *  presents meanwhile (one it had queued when it was paused) moves neither the picture nor the playhead, so a shape
	 *  let go before the seek has landed is still saved on the frame pressed on. */
	holdFrame(): void {
		this.#host.stayPaused();
		const el = this.#host.element();
		if (!el || el.paused || el.ended) return;
		el.pause();
		this.#heldFrame = secondsOf(this.#host.cursor(), this.#host.base());
		seekThrough(el, this.#heldFrame + INTO_FRAME);
	}

	/** Whether the element is at, or on its way to, the seek that holds `held`. */
	#holds(held: number): boolean {
		return Math.abs((this.#host.element()?.currentTime ?? 0) - held - INTO_FRAME) < INTO_FRAME / 2;
	}

	open(seconds: number | null): void {
		const el = this.#host.element();
		// One opened after the app's decoder gave up opens on the frame that decoder was on (`metadata`). An element put at
		// a moment before it read its media goes there by itself, unless it states less than that: it is asked again then.
		if (this.#resumes || seconds === null || !el || el.currentTime === seconds) return;
		seekThrough(el, seconds);
	}

	/** The `<video>` element read its media: whether it has a picture, and, after the app's decoder gave up, the frame
	 *  that decoder was on. */
	metadata(video: HTMLVideoElement): void {
		this.noPicture = video.videoWidth === 0;
		const at = this.#resumeAt;
		this.#resumeAt = null;
		if (at !== null) this.seek(at);
	}

	/** Playback stopped: the playhead is put where the element stands, a little past where its holder last read it. */
	paused(paused: boolean): undefined {
		if (paused && this.#playedSince) this.#host.placed(this.moment(), true);
		this.#playedSince = !paused;
	}

	attach(stage: TransportStage): () => void {
		this.#stage = stage;
		this.#watchFrames();
		return () => {
			this.#stage = null;
		};
	}

	/** Each presented frame is drawn on the stage and becomes the playhead the shapes are drawn at, the frame and its
	 *  shapes in one render (`showVideoFrame`): the frame its own time (`mediaTime`) falls in. */
	#watchFrames(): void {
		const video = this.#host.element();
		if (!(video instanceof HTMLVideoElement) || !('requestVideoFrameCallback' in video)) return;
		const onframe = (now: number, meta: VideoFrameCallbackMetadata) => {
			const stage = this.#stage;
			if (!stage) return;
			// While a frame is held for a gesture, a frame the element presents is not shown: the picture and the playhead
			// stay on the frame pressed on until the seek back into it lands (`holdFrame`).
			if (this.#heldFrame === null) {
				stage.meter?.request(Math.min(now, meta.presentationTime));
				stage.image.showVideoFrame(() =>
					this.#host.setCursor(nearestUnit(meta.mediaTime, this.#host.base())),
				);
			}
			video.requestVideoFrameCallback(onframe);
		};
		video.requestVideoFrameCallback(onframe);
	}

	shapesLoaded({ image }: TransportStage): void {
		this.#host.setCursor(unitAt(this.#host.element()?.currentTime ?? 0, this.#host.base()));
		image.showVideoFrame();
	}

	/** A seek that goes elsewhere than the held frame (a step, a press on the strip) ends the hold: the playhead follows
	 *  the element again. */
	seeking(): void {
		if (this.#heldFrame !== null && !this.#holds(this.#heldFrame)) this.#heldFrame = null;
	}

	/** A seek lands: the frame it shows is drawn, and the playhead the shapes are drawn at is the element's (a frame
	 *  presented after it refines it to that frame's own time), or, for the seek that holds a frame, that frame's own
	 *  time. A paused seek presents no frame to watch on every browser, so this does not wait for one. */
	seeked(): void {
		const at = this.#host.element()?.currentTime ?? 0;
		const held = this.#heldFrame;
		this.#heldFrame = null;
		const base = this.#host.base();
		// The held frame is a unit's start; the element's clock is anywhere in the frame it shows.
		const unit = held !== null && this.#holds(held) ? nearestUnit(held, base) : unitAt(at, base);
		const stage = this.#stage;
		if (stage) stage.image.showVideoFrame(() => this.#host.setCursor(unit));
		else this.#host.setCursor(unit);
	}
}
