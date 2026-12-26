/**
 * A film played from the app's own decoder (path A′, ADR 0045): the decoder draws every frame (`FilmPlayer`), and a
 * hidden `<audio>` element playing the same file is the sound and the clock. Paused, the playhead is a frame of the
 * file's own table: a step goes to the frame beside it, a seek to the frame the time falls in, and the element's clock
 * is put inside the frame reached, so the sound is there and playing again starts on it. Playing, the clock names the
 * frame each animation frame. A pause shows the frame being heard, never one before the frame shown.
 */
import { frameIn } from '@ui-kit/core/element-size';
import type { ImageStageContext } from '@workbench/image';
import { unitAt, unitMiddle } from '../time-base.ts';
import { seekThrough } from '../transport/seek.ts';
import { start, type TransportHost, type VideoTransport } from '../transport/transport.ts';
import type { Film } from './film.ts';
import type { Frame } from './frames.ts';
import { FilmPlayer, type PlayerOptions } from './player.svelte.ts';
import { outputLatency } from './sound.ts';

/** Whether this build keeps the browser suite's readings of a film (`test-hooks.ts`): a production build keeps none, and
 *  carries none of their code. */
const READINGS = import.meta.env.DEV || import.meta.env.MODE === 'e2e';

/** The most a film's sound goes on past its last frame, in seconds, for Play there to start over: what a file's sound is
 *  padded by. A sound that goes on for longer is played out. */
const LAST_REST = 0.5;

/** The stage a decoded film is drawn on: the image stage's own view, whose picture takes the decoder's textures. */
type FilmStage = Pick<ImageStageContext, 'image' | 'meter'>;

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

	open(seconds: number): void {
		// Playing already, it plays from where it was to open (`paused`).
		if (this.#host.element()?.paused === false) return;
		// Where the person stepped or sought to already stays: a jump still being reached puts the element's clock there
		// itself, and a frame reached has it put inside it again now. Else the playhead opens where it was asked to.
		const reached = this.player.current;
		if (this.#moved && (reached || this.#goingTo !== null)) {
			if (this.#goingTo === null) this.#land(reached);
			return;
		}
		this.#goTo(seconds, this.player.seek(seconds));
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
		if (p.onLast && el.duration - el.currentTime < LAST_REST) el.currentTime = 0;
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

	attach({ image }: FilmStage): () => void {
		// Each frame drawn is the playhead the shapes are drawn at, in one render of the stage.
		return this.player.attach(image, (frame) => {
			this.#sentTo = null;
			image.showFrame(() => this.#host.setCursor(this.#unitOf(frame)));
		});
	}

	shapesLoaded({ image }: FilmStage): void {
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
