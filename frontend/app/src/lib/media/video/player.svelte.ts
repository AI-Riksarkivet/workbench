/**
 * A film on path A′ (ADR 0045, `docs/design/renderer.md` §4): every frame, playing and paused, read by mediabunny,
 * decoded by WebCodecs (`decoder.ts`) and copied once into the ring of textures on the image stage (`ring.ts`), from
 * which the stage draws the frame shown. The sound and the clock are a hidden `<audio>` element playing the same file
 * (the holder's), whose `currentTime` is smoothed (`clock.ts`) and moved back by the sound's output latency.
 *
 * - **Paused, the frame is a frame**, not a time: `shown` is the sample-table entry drawn, a step goes to the entry
 *   beside it (`step`), a seek to the entry the time falls in (`seek`). The holder puts the element's clock inside the
 *   frame shown, so playing again starts on it.
 * - **Playing**, each animation frame draws the frame the smoothed clock names (`tick`), and the decoder keeps the
 *   frames after it ready. The clock's frame is the ring's playhead then, not the frame drawn last: a ring whose window
 *   followed the frame drawn would refuse every frame once decoding fell a window behind the clock, and never draw again.
 *   Fallen behind, the latest frame decoded before the clock's is drawn, and the decoder is sent on to the clock's
 *   frame (from its keyframe when that is further than the next group), so the picture catches up instead of stopping.
 * - **Paused where it was heard**: a pause shows the frame the clock names then (decoded if it is not held, with the
 *   spinner's rule), and the sound is put inside that frame, never back to a frame drawn earlier.
 * - **Steps and seeks are queued**, each from where the one before it landed: two quick presses are two steps.
 * - **A failure is said, once** (`failure`): the decoder's, a read of the file's, a frame larger than this GPU's
 *   textures. Its holder shows the film another way and says why.
 * - **A long jump shows no frames in between**: while a frame sought is being reached, a frame that comes out is drawn
 *   only when it is within `NEAR` frames of it; otherwise the old frame stays, and `waiting` turns on after
 *   `SPINNER_MS`. A step shows its own frame and no other, so the next step goes on from it.
 * - **Lost with the device**: the ring's slots are gone; on the new device a ring is made and the frame shown is decoded
 *   again.
 */
import type { FrameSlot, PictureStage } from '#lib/media/image/picture.ts';
import { rebase, type TimeBase } from '#lib/media/time/time-base.ts';
import { SmoothedClock } from './clock.ts';
import { FilmDecoder } from './decoder.ts';
import type { Film } from './film.ts';
import { before, secondsOfUnits, type Frame } from './frames.ts';
import { planeLayout, shapeOf, slotBytes, type PlaneLayout } from './planes.ts';
import { FrameRing, framesAhead, RING_BYTES, slotsFor } from './ring.ts';

/** How near, in frames, a frame that comes out on the way to a wanted one must be to be drawn. */
const NEAR = 3;
/** How long a frame may be waited for before the stage says so. */
const SPINNER_MS = 400;
/** Frames kept ready after the one shown, paused as playing (or as many as the ring keeps after it): a step on is a
 *  lookup, and playing starts with a quarter of a second of a 30 fps film already decoded. */
const AHEAD = 8;
/** Whether this build keeps the browser suite's readings (the steps' times, the frames drawn): a production build
 *  keeps none. */
const READINGS = import.meta.env.DEV || import.meta.env.MODE === 'e2e';
/** How many of the frames drawn last are kept for the suite. */
const DRAWN_KEPT = 2000;

/** The ring's budget in force: `RING_BYTES`, unless the browser suite set another (`test-hooks.ts`, which only a build
 *  for the suite or for development imports). */
let ringBytes = RING_BYTES;
export function setRingBytes(bytes: number): void {
	if (bytes > 0) ringBytes = bytes;
}

/** How a step's time is measured: from the ask to the frame drawn, for the browser suite's readings. */
export interface StepReading {
	ms: number;
	/** Whether the frame was in the ring when asked for. */
	inRing: boolean;
}

const message = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

export class FilmPlayer {
	readonly film: Film;
	readonly decoder: FilmDecoder;
	readonly clock = new SmoothedClock();
	/** The frame drawn now. */
	shown = $state.raw<Frame | null>(null);
	/** A frame is being reached and has been for `SPINNER_MS`. */
	waiting = $state(false);
	/** Why this film cannot be shown by its own decoder, once that is so. */
	failure = $state<string | null>(null);
	/** Why a frame's planes could not be read, when one could not: the readout's and the suite's. */
	planesRefusal: string | null = null;
	/** What a frame drawn tells the holder: draw the stage, and move the playhead to it. */
	onShow: ((frame: Frame, slot: FrameSlot) => void) | null = null;
	/** Every step's time, newest last (the browser suite reads them; empty in production). */
	readonly steps: StepReading[] = [];
	/** How many times playing has started: what the suite tells one play's readings from the last one's by. */
	plays = 0;
	/** The frames skipped while playing: a frame the clock passed that was never drawn. */
	skipped = 0;
	/** The sound's output latency the clock takes off while playing, in seconds (the holder reads it). */
	latency = 0;
	/** The frames the clock named at an animation frame before they were decoded: due, and not drawn when due. */
	missed = 0;
	#missedSeq = -1;
	/** The frames drawn while playing. */
	drawnPlaying = 0;
	/** The last frames drawn, by their time in the track's units, oldest first (the browser suite reads them; empty in
	 *  production). */
	readonly drawn: number[] = [];
	/** At the last animation frame while playing: the clock's moment, and the frame it named (the one drawn when the
	 *  ring held it). */
	named: { seconds: number; seq: number; pts: number; drawn: boolean } | null = null;
	#untrack: (() => void) | null = null;
	#stage: PictureStage | null = null;
	#ring: FrameRing<FrameSlot> | null = null;
	/** How frames are copied into the ring: as the first frame's planes are, until a frame says otherwise. */
	#copy: PlaneLayout | 'rgba';
	/** A frame's planes could not be read: the film's frames are copied the browser's way from then on. */
	#planesRefused = false;
	/** Whether a frame has chosen the copy yet (`#arrived`). */
	#copyChosen = false;
	/** Rings made again for another copy (`#remakeRing`): the suite's. */
	ringsMade = 0;
	/** The frame being reached, paused. */
	#target: Frame | null = null;
	/** The frame the clock named last, playing: the ring's playhead. */
	#playhead: Frame | null = null;
	/** Whether the target was jumped to (a seek), when a frame near it may be shown first; a step shows only its own. */
	#jumping = false;
	#stepAsked: { at: number; inRing: boolean } | null = null;
	#spinner: ReturnType<typeof setTimeout> | null = null;
	#playing = false;
	#closed = false;
	/** The clock named a moment whose frames are not read yet, and they are being read. */
	#finding = false;
	/** The steps and seeks asked, each run after the one before it has landed. */
	#queue: Promise<unknown> = Promise.resolve();
	/** The seek asked last: a seek still queued behind a later one is not made. */
	#seekSeq = 0;

	constructor(film: Film) {
		this.film = film;
		this.#copy = film.hardware ? 'rgba' : 'i420';
		this.decoder = new FilmDecoder(film, {
			onFrame: (frame, image) => this.#arrived(frame, image),
			held: (frame) => (this.#ring?.has(frame) || this.#ring?.coming(frame)) ?? false,
			heldAfter: (frame) => this.#ring?.window().filter((f) => before(frame, f)).length ?? 0,
			onFail: (reason) => this.#fail(reason),
		});
		// The browser suite's hooks reach the film (`test-hooks.ts`); a production build leaves this out.
		if (READINGS)
			void import('./test-hooks.ts').then(({ track }) => {
				if (!this.#closed) this.#untrack = track(this);
			});
	}

	/** The ring's slots and their bytes now, for the readout and the suite. */
	get ringUse(): {
		slots: number;
		made: number;
		held: number;
		bytes: number;
		budget: number;
		copy: PlaneLayout | 'rgba';
	} {
		const ring = this.#ring;
		const copy = this.#copy;
		const frameBytes = slotBytes(this.film.width, this.film.height, copy !== 'rgba');
		return {
			copy,
			slots: ring?.slots ?? 0,
			made: ring?.made ?? 0,
			held: ring?.size ?? 0,
			bytes: (ring?.made ?? 0) * frameBytes,
			budget: ringBytes,
		};
	}

	/** Draw on `stage`, which shows this film's frames (`attachFrames`): a ring is made on its device now and after each
	 *  loss, and the frame shown is decoded again into it. */
	attach(stage: PictureStage): () => void {
		this.#stage = stage;
		stage.onFramesLost = () => {
			this.#ring?.free();
			this.#ring = null;
		};
		stage.onFramesReady = () => {
			this.#makeRing();
			const again = this.#target ?? this.shown;
			if (again) this.#reach(again, this.#jumping);
		};
		this.#makeRing();
		// A frame asked for before the stage was there waits for the ring (`#reach`): it is reached now.
		const waiting = this.#target ?? this.shown;
		if (waiting) this.#reach(waiting, this.#jumping);
		return () => {
			stage.onFramesLost = undefined;
			stage.onFramesReady = undefined;
			// The stage draws no slot about to be destroyed: one bound to a destroyed texture fails the whole submit.
			stage.hideFrame();
			this.#ring?.free();
			this.#ring = null;
			this.#stage = null;
		};
	}

	#makeRing(): void {
		const stage = this.#stage;
		if (!stage || this.#ring || this.failure) return;
		// A frame larger than this GPU's textures can never be copied: said before anything is decoded.
		const limit = stage.frameLimit();
		if (limit === null) return;
		const { width, height } = this.film;
		if (width > limit || height > limit) {
			this.#fail(`its frames are ${width} × ${height}, larger than this GPU’s ${limit} a side`);
			return;
		}
		const copy = this.#copy;
		this.#ring = new FrameRing<FrameSlot>(slotsFor(ringBytes, width, height, copy !== 'rgba'), {
			make: () => stage.frameSlot(copy),
			write: (slot, image) => stage.writeFrameSlot(slot, image),
			free: (slot) => stage.freeFrameSlot(slot),
		});
	}

	/**
	 * How `image` is copied: as its planes, unless the film is decoded in hardware (its frames on the GPU, where reading
	 * them back is the cost the planes save), a frame's planes could not be read once, or its format or size is not one
	 * the planes take (`planeLayout`). A ring made for another copy is made again for this one; its frames are let go.
	 */
	#copyOf(image: VideoFrame): PlaneLayout | 'rgba' {
		if (this.film.hardware || this.#planesRefused) return 'rgba';
		return planeLayout(shapeOf(image), this.film) ?? 'rgba';
	}

	/** The time a frame begins, in seconds on the element's timeline. */
	secondsOf(frame: Frame): number {
		return secondsOfUnits(frame.pts, this.film.resolution);
	}

	/** The unit of `base` a frame is on: the one whose start is nearest the frame's start, exactly, from the frame's own
	 *  time in the track's units. */
	unitOf(frame: Frame, base: TimeBase): number {
		return rebase(frame.pts, { num: 1, den: this.film.resolution }, base);
	}

	/** A moment inside `frame` (a quarter of it in), where the element's clock is put for it: playing from there shows it
	 *  first, and the element's rounding of the time cannot name the frame before. */
	inside(frame: Frame): number {
		return secondsOfUnits(frame.pts + Math.max(0, frame.duration) / 4, this.film.resolution);
	}

	/** Ask the decoder for `frame` and `AHEAD` frames after it, or as many as the ring keeps after the playhead where it
	 *  keeps fewer (8 slots at 4K): a want for more than it keeps is never met, and would feed the decoder on to the file's
	 *  end for frames it lets go of. */
	#want(frame: Frame, playing = false): void {
		const room = this.#ring ? framesAhead(this.#ring.slots) : AHEAD;
		this.decoder.want(frame, Math.min(AHEAD, room), room, playing);
	}

	/** The frame being reached, else the one shown. */
	get current(): Frame | null {
		return this.#target ?? this.shown;
	}

	// ── failing ──

	#fail(reason: string): void {
		if (this.failure !== null || this.#closed) return;
		this.failure = reason;
		// The frame being reached stays named (`current`): the element's path opens on it.
		this.#stopSpinner();
		this.decoder.close();
	}

	/** Run `job` after every step and seek asked before it; a failure in it is the film's, said once. */
	#enqueue<T>(job: () => Promise<T | null>): Promise<T | null> {
		const run = this.#queue.then(job).catch((error: unknown) => {
			this.#fail(`the file could not be read (${message(error)})`);
			return null;
		});
		this.#queue = run;
		return run;
	}

	// ── reaching a frame ──

	#arrived(frame: Frame, image: VideoFrame): void {
		const ring = this.#ring;
		if (!ring || this.failure !== null) {
			image.close();
			return;
		}
		// The first frame chooses the copy; a later frame that needs another sends the film to the browser's copy for the
		// rest of it, so a film whose frames change size or format makes its ring again once, not at every change.
		const wanted = this.#copyOf(image);
		const copy = !this.#copyChosen || wanted === this.#copy ? wanted : 'rgba';
		this.#copyChosen = true;
		let into = ring;
		if (copy !== this.#copy) {
			this.#copy = copy;
			this.#remakeRing(ring);
			if (!this.#ring) {
				image.close();
				return;
			}
			into = this.#ring;
		}
		const cursor = this.#playing
			? (this.#playhead ?? this.shown ?? frame)
			: (this.#target ?? this.shown ?? frame);
		let kept: boolean | Promise<boolean>;
		try {
			kept = into.offer(frame, image, cursor);
		} catch (error) {
			this.#fail(`a decoded frame could not be copied to the GPU (${message(error)})`);
			return;
		}
		if (kept === true) this.#ready(frame);
		else if (kept !== false)
			kept.then(
				(held) => {
					if (held && this.#ring === into) this.#ready(frame);
				},
				(error: unknown) => this.#refusePlanes(into, error),
			);
	}

	/** A frame's planes could not be read: the film's frames are copied the browser's way from then on, into a ring made
	 *  for it, and the frame wanted is decoded again into it. Said in the readout, never to the annotator: nothing they
	 *  see changes. */
	#refusePlanes(ring: FrameRing<FrameSlot>, error: unknown): void {
		if (this.#closed || this.#ring !== ring || this.#planesRefused) return;
		this.#planesRefused = true;
		this.planesRefusal = message(error);
		this.#copy = 'rgba';
		this.#remakeRing(ring);
	}

	/** Let `ring` go for one made for the copy in force; the frame shown leaves the stage with it and is reached again,
	 *  drawn once it is in the new ring. */
	#remakeRing(ring: FrameRing<FrameSlot>): void {
		this.#stage?.hideFrame();
		ring.free();
		this.#ring = null;
		this.#makeRing();
		if (READINGS) this.ringsMade += 1;
		const again = this.#target ?? this.shown;
		if (again) this.#reach(again, this.#jumping);
	}

	/** `frame` is in the ring: paused, drawn when it is the frame wanted or, on a jump, near it. Playing, the next
	 *  animation frame draws what the clock names. */
	#ready(frame: Frame): void {
		if (this.#playing || this.failure !== null) return;
		const target = this.#target;
		if (target === null) return;
		if (frame.seq === target.seq) this.#draw(frame);
		else if (this.#jumping && this.#near(frame, target)) this.#draw(frame, false);
	}

	/** Whether `frame` is within `NEAR` frames of `target`, counted in frames of the table. */
	#near(frame: Frame, target: Frame): boolean {
		const step = before(frame, target) ? 1 : -1;
		let at: Frame | null | undefined = frame;
		for (let i = 0; i < NEAR; i += 1) {
			at = at ? this.decoder.index.beside(at, step) : undefined;
			if (!at) return false;
			if (at.seq === target.seq) return true;
		}
		return false;
	}

	/** Draw `frame` from its slot; `done` when it is the frame wanted, which ends the reach. */
	#draw(frame: Frame, done = true): void {
		const slot = this.#ring?.slotOf(frame);
		if (!slot || !this.#stage) return;
		this.#stage.showFrameSlot(slot);
		this.shown = frame;
		if (READINGS) {
			this.drawn.push(frame.pts);
			if (this.drawn.length > DRAWN_KEPT) this.drawn.splice(0, this.drawn.length - DRAWN_KEPT);
		}
		this.onShow?.(frame, slot);
		if (!done) return;
		if (this.#target?.seq === frame.seq) {
			this.#target = null;
			this.#stopSpinner();
		}
		const asked = this.#stepAsked;
		if (asked) {
			if (READINGS) this.steps.push({ ms: performance.now() - asked.at, inRing: asked.inRing });
			this.#stepAsked = null;
		}
	}

	#stopSpinner(): void {
		if (this.#spinner !== null) clearTimeout(this.#spinner);
		this.#spinner = null;
		this.waiting = false;
	}

	/** Reach `frame`: drawn at once from the ring, else decoded, the old frame staying until it is, or, on a jump, one
	 *  near it. */
	#reach(frame: Frame, jumping: boolean): void {
		if (this.#closed || this.failure !== null) return;
		this.#target = frame;
		this.#jumping = jumping;
		// No ring yet (the stage is not drawn): `attach` reaches the target once it has made one, and nothing decoded
		// before then could be kept.
		if (!this.#ring) return;
		this.decoder.prune(frame, ...(this.shown ? [this.shown] : []));
		if (this.#ring.has(frame)) {
			this.#draw(frame);
			this.#want(frame);
			return;
		}
		this.#stopSpinner();
		this.#spinner = setTimeout(() => {
			if (this.#target !== null) this.waiting = true;
		}, SPINNER_MS);
		this.#want(frame);
	}

	/** Show the frame the moment `seconds` falls in, exactly. Resolves with it once found (it is drawn when decoded); a
	 *  seek a later one replaced before its turn resolves null. */
	seek(seconds: number): Promise<Frame | null> {
		const seq = ++this.#seekSeq;
		return this.#enqueue(async () => {
			if (seq !== this.#seekSeq || this.#closed) return null;
			const frame = await this.decoder.frameAt(seconds);
			if (frame === null || this.#closed) return frame;
			this.#reach(frame, true);
			return frame;
		});
	}

	/** Show the frame on unit `unit` of `base`: the frame whose nearest unit it is (`unitOf`, its inverse), else, where
	 *  no frame begins near it, the frame its start falls in. */
	seekUnit(unit: number, base: TimeBase): Promise<Frame | null> {
		const seq = ++this.#seekSeq;
		return this.#enqueue(async () => {
			if (seq !== this.#seekSeq || this.#closed) return null;
			const units = rebase(unit, base, { num: 1, den: this.film.resolution });
			let frame = await this.decoder.frameAt(units / this.film.resolution);
			if (frame === null || this.#closed) return frame;
			if (this.unitOf(frame, base) < unit) {
				const next = await this.decoder.beside(frame, 1);
				if (next && this.unitOf(next, base) === unit) frame = next;
			}
			this.#reach(frame, true);
			return frame;
		});
	}

	/** Show the frame `n` frames on (or back, `n` negative) from the one shown or being reached, once every step and seek
	 *  asked before it has landed. */
	step(n: number): Promise<Frame | null> {
		const asked = performance.now();
		return this.#enqueue(async () => {
			let at = this.#target ?? this.shown;
			if (at === null || this.#closed) return null;
			const sign: 1 | -1 = n < 0 ? -1 : 1;
			for (let i = 0; i < Math.abs(n); i += 1) {
				const next: Frame | null = await this.decoder.beside(at, sign);
				if (next === null) break;
				at = next;
			}
			if (this.#closed) return at;
			this.#stepAsked = { at: asked, inRing: this.#ring?.has(at) ?? false };
			this.#reach(at, false);
			return at;
		});
	}

	// ── playing ──

	/** Playing starts or stops. Started, the reach in hand (a step, a seek) gives way to the clock. */
	setPlaying(playing: boolean): void {
		if (playing && !this.#playing) {
			this.plays += 1;
			this.named = null;
			this.#target = null;
			this.#stepAsked = null;
			this.#stopSpinner();
			this.#playhead = this.shown;
		}
		this.#playing = playing;
		if (!playing) this.clock.stop();
	}

	/** Each animation frame while playing: the frame the clock names at `seconds` (latency already taken off) drawn
	 *  when the ring holds it, else the latest decoded before it, the decoder sent on to it. */
	tick(seconds: number): void {
		if (!this.#playing || this.#closed || this.failure !== null) return;
		const frame = this.decoder.index.at(Math.round(seconds * this.film.resolution));
		if (frame === undefined) {
			// Its stretch of the table is not read yet: read once, and wanted when found.
			if (this.#finding) return;
			this.#finding = true;
			this.decoder
				.frameAt(seconds)
				.then((found) => {
					if (found && this.#playing && this.failure === null) {
						this.#playhead = found;
						this.#want(found, true);
					}
				})
				.catch((error: unknown) => this.#fail(`the file could not be read (${message(error)})`))
				.finally(() => (this.#finding = false));
			return;
		}
		this.#playhead = frame;
		const shown = this.shown;
		const held = this.#ring?.has(frame) ?? false;
		this.named = {
			seconds,
			seq: frame.seq,
			pts: frame.pts,
			drawn: held || shown?.seq === frame.seq,
		};
		if (shown && shown.seq === frame.seq) return;
		// Named at an animation frame and not decoded yet: the one way a frame due when the page draws is not drawn.
		if (!held && this.#missedSeq !== frame.seq) {
			this.missed += 1;
			this.#missedSeq = frame.seq;
		}
		const drawn = held ? frame : this.#latestBefore(frame);
		if (drawn) this.#drawPlaying(drawn);
		this.decoder.prune(frame, ...(this.shown ? [this.shown] : []));
		this.#want(frame, true);
	}

	/** The latest frame held before `frame` and after the one shown: what is drawn while decoding is behind the clock. */
	#latestBefore(frame: Frame): Frame | null {
		const shown = this.shown;
		let latest: Frame | null = null;
		for (const f of this.#ring?.frames() ?? []) {
			if (!before(f, frame) || (shown && !before(shown, f))) continue;
			if (latest === null || before(latest, f)) latest = f;
		}
		return latest;
	}

	/** Draw `frame` while playing; every frame the clock passed since the one drawn, and never drawn, is a skip. */
	#drawPlaying(frame: Frame): void {
		const shown = this.shown;
		if (shown && before(shown, frame)) {
			let between = this.decoder.index.beside(shown, 1);
			while (between && between.seq !== frame.seq && before(between, frame)) {
				this.skipped += 1;
				between = this.decoder.index.beside(between, 1);
			}
		}
		this.drawnPlaying += 1;
		this.#draw(frame);
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#untrack?.();
		this.#stopSpinner();
		this.decoder.close();
		this.#stage?.hideFrame();
		this.#ring?.free();
		this.#ring = null;
		this.film.dispose();
	}
}
