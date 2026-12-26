import { frameShown, nearestUnit, secondsOf, unitAt, unitMiddle } from '../time-base.ts';
import { seekThrough } from './seek.ts';
import {
	start,
	startOver,
	type TransportHost,
	type TransportStage,
	type VideoTransport,
} from './transport.ts';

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

	open(seconds: number): void {
		const el = this.#host.element();
		// One opened after the app's decoder gave up opens on the frame that decoder was on (`metadata`). An element put at
		// a moment before it read its media goes there by itself, unless it states less than that: it is asked again then.
		if (this.#resumes || !el || el.currentTime === seconds) return;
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
		const el = this.#host.element();
		if (!paused && el && this.#kind === 'video')
			startOver(el, this.#host.declared() ? this.#host.base() : undefined);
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
		this.#host.setCursor(this.#shown());
		image.showVideoFrame();
	}

	/** The unit of what the element shows: the one its clock is anywhere in, and at a film's very end its last frame. */
	#shown(): number {
		const el = this.#host.element();
		const base = this.#host.base();
		const at = el?.currentTime ?? 0;
		return this.#kind === 'video' ? frameShown(at, el?.duration ?? 0, base) : unitAt(at, base);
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
		const held = this.#heldFrame;
		this.#heldFrame = null;
		// The held frame is a unit's start.
		const unit =
			held !== null && this.#holds(held) ? nearestUnit(held, this.#host.base()) : this.#shown();
		const stage = this.#stage;
		if (stage) stage.image.showVideoFrame(() => this.#host.setCursor(unit));
		else this.#host.setCursor(unit);
	}
}
