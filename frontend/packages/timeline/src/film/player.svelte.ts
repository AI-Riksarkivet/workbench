/**
 * A film on path A′ (ADR 0045, `docs/design/renderer.md` §4): every frame, playing and paused, read by mediabunny,
 * decoded by WebCodecs (`decoder.ts`) and copied once into the ring of textures on the image stage (`ring.ts`), from
 * which the stage draws the frame shown. The sound and the clock are a hidden `<audio>` element playing the same file
 * (the holder's), whose `currentTime` is smoothed (`clock.ts`) and moved back by the sound's output latency.
 *
 * - **Paused, the frame is a frame**, not a time: `shown` is the sample-table entry drawn, a step goes to the entry
 *   beside it (`step`), a seek to the entry the time falls in (`seek`). The holder puts the element's clock inside the
 *   frame shown, so playing again starts on it.
 * - **Playing**, each animation frame draws the frame the smoothed clock names (`frame`), and the decoder keeps the
 *   frames after it ready. The clock's frame is the ring's playhead then, not the frame drawn last: a ring whose window
 *   followed the frame drawn would refuse every frame once decoding fell a window behind the clock, and never draw again.
 *   Fallen behind, the latest frame decoded before the clock's is drawn, and the decoder is sent on to the clock's
 *   frame (from its keyframe when that is further than the next group), so the picture catches up instead of stopping.
 *   The clock is moved on once an animation frame, by `frame`; every other reader in that frame (the strip's playhead)
 *   reads the moment it drew (`moment`).
 * - **Steps and seeks are queued**, each from where the one before it landed: two quick presses are two steps.
 * - **A failure is said, once** (`onFail`): the decoder's, a read of the file's, a frame larger than this GPU's
 *   textures. Its holder shows the film another way and says why.
 * - **A long jump shows no frames in between**: while a frame sought is being reached, a frame that comes out is drawn
 *   only when it is within `NEAR` frames of it; otherwise the old frame stays, and `waiting` turns on after
 *   `SPINNER_MS`. A step shows its own frame and no other, so the next step goes on from it.
 * - **Lost with the device**: the ring's slots are gone; on the new device a ring is made and the frame shown is decoded
 *   again.
 */
import type { FrameSlot, ImageView, PictureStage } from '@workbench/image';
import { rebase, type TimeBase } from '../time-base.ts';
import { SmoothedClock } from './clock.ts';
import { FilmDecoder, type DecoderProbe } from './decoder.ts';
import { errorText, type Film } from './film.ts';
import { before, secondsOfUnits, type Frame } from './frames.ts';
import { FrameRing, framesAhead, RING_BYTES, slotBytes, slotsFor } from './ring.ts';

/** How near, in frames, a frame that comes out on the way to a wanted one must be to be drawn. */
const NEAR = 3;
/** How long a frame may be waited for before the stage says so. */
const SPINNER_MS = 400;
/** Frames kept ready after the one shown, paused as playing (or as many as the ring keeps after it): a step on is a
 *  lookup, and playing starts with a quarter of a second of a 30 fps film already decoded. */
const AHEAD = 8;

/** What a player tells whoever watches it: the browser suite's readings (`test-hooks.ts`), which only a build for the
 *  suite or for development installs. None in production. */
export interface FilmProbe extends DecoderProbe {
	/** The player is open: what it is now is read from it. */
	opened(player: FilmPlayer): void;
	/** It was closed. */
	closed(): void;
	/** Playing started. */
	played(): void;
	/** At an animation frame while playing: the clock's moment `seconds` named `frame`, which the ring held (`held`), or
	 *  which was the frame shown already (`onShown`). */
	named(seconds: number, frame: Frame, held: boolean, onShown: boolean): void;
	/** `frame` was drawn, `previous` having been shown before it, while playing or paused. */
	drawn(frame: Frame, previous: Frame | null, playing: boolean): void;
	/** A step landed `ms` after it was asked, its frame held in the ring when asked (`inRing`) or decoded. */
	stepped(ms: number, inRing: boolean): void;
}

/** How a player is made: what its failure tells its holder, with the frame it was on or reaching (null before any);
 *  the ring's byte budget (`RING_BYTES`); and who watches it. */
export interface PlayerOptions {
	onFail: (reason: string, at: Frame | null) => void;
	ringBytes?: number;
	probe?: FilmProbe | null;
	/** Ask an animation frame of the window the film is shown in (`FilmDecoder`'s `frames`). */
	frames?: (callback: FrameRequestCallback) => () => void;
}

/** What the player is doing. Paused, the frame being reached (`target`: a seek's when `jumping`, else a step's, timed
 *  from `stepAsked`); playing, the frame the clock named last (`playhead`, the ring's); failed, with the frame it was on
 *  or reaching; closed. */
type Mode =
	| {
			kind: 'paused';
			target: Frame | null;
			jumping: boolean;
			stepAsked: { at: number; inRing: boolean } | null;
	  }
	| { kind: 'playing'; playhead: Frame | null }
	| { kind: 'failed'; reason: string; at: Frame | null }
	| { kind: 'closed' };

const RESTING: Mode = { kind: 'paused', target: null, jumping: false, stepAsked: null };

export class FilmPlayer {
	readonly film: Film;
	readonly decoder: FilmDecoder;
	/** The ring's budget in bytes. */
	readonly ringBytes: number;
	/** The frame drawn now. */
	shown = $state.raw<Frame | null>(null);
	/** A frame is being reached and has been for `SPINNER_MS`. */
	waiting = $state(false);
	/** The sound's output latency the clock takes off while playing, in seconds (`play`). */
	latency = 0;
	readonly #clock = new SmoothedClock();
	readonly #probe: FilmProbe | null;
	readonly #onFail: (reason: string, at: Frame | null) => void;
	#mode: Mode = RESTING;
	#stage: PictureStage | null = null;
	/** What a frame drawn tells the holder: draw the stage, and move the playhead to it (`attach`). */
	#show: ((frame: Frame) => void) | null = null;
	/** Lets the stage's frames go (`attach`). */
	#detach: (() => void) | null = null;
	#ring: FrameRing<FrameSlot> | null = null;
	#spinner: ReturnType<typeof setTimeout> | null = null;
	/** The clock named a moment whose frames are not read yet, and they are being read. */
	#finding = false;
	/** The steps and seeks asked, each run after the one before it has landed. */
	#queue: Promise<unknown> = Promise.resolve();
	/** The seek asked last: a seek still queued behind a later one is not made. */
	#seekSeq = 0;
	/** How often it has been played. */
	#plays = 0;

	constructor(film: Film, { onFail, ringBytes = RING_BYTES, probe = null, frames }: PlayerOptions) {
		this.film = film;
		this.ringBytes = ringBytes;
		this.#probe = probe;
		this.#onFail = onFail;
		this.decoder = new FilmDecoder(film, {
			onFrame: (frame, image) => this.#arrived(frame, image),
			held: (frame) => this.#ring?.has(frame) ?? false,
			heldAfter: (frame) => this.#ring?.frames().filter((f) => before(frame, f)).length ?? 0,
			onFail: (reason) => this.#fail(reason),
			probe,
			frames,
		});
		probe?.opened(this);
	}

	/** The ring's slots and their bytes now, for the browser suite. */
	get ringUse(): {
		slots: number;
		made: number;
		held: number;
		bytes: number;
		budget: number;
	} {
		const ring = this.#ring;
		const made = ring?.made ?? 0;
		return {
			slots: ring?.slots ?? 0,
			made,
			held: ring?.size ?? 0,
			bytes: made * slotBytes(this.film.width, this.film.height),
			budget: this.ringBytes,
		};
	}

	/** Why this film cannot be shown by its own decoder, once that is so. */
	get failure(): string | null {
		return this.#mode.kind === 'failed' ? this.#mode.reason : null;
	}

	/** The frame being reached, else the one shown; failed, the one it was on or reaching. */
	get current(): Frame | null {
		const mode = this.#mode;
		if (mode.kind === 'paused') return mode.target ?? this.shown;
		if (mode.kind === 'failed') return mode.at;
		return this.shown;
	}

	/** Whether the frame shown is the file's last. */
	get onLast(): boolean {
		return this.shown !== null && this.decoder.index.beside(this.shown, 1) === null;
	}

	/** The moment the frame drawn last while playing is at, the sound's latency off (`frame`): what every other reader
	 *  in the animation frame shows. Null while paused and before a play's first frame. */
	get moment(): number | null {
		return this.#clock.moment;
	}

	/** Draw on `image`'s stage, which shows this film's frames from now (`attachFrames`): a ring is made on its device
	 *  now and after each loss, and the frame shown is decoded again into it. Each frame drawn is handed to `show`, which
	 *  draws the stage. What is returned lets the stage go. */
	attach(image: ImageView, show: (frame: Frame) => void): () => void {
		this.#stage = image.picture;
		this.#show = show;
		this.#detach = image.attachFrames(this.film.width, this.film.height, {
			lost: () => {
				this.#ring?.free();
				this.#ring = null;
			},
			ready: () => {
				this.#makeRing();
				this.#again();
			},
		});
		return () => this.#release();
	}

	/** Let the stage go: no frame is drawn from a slot about to be destroyed (one bound to a destroyed texture fails the
	 *  whole submit), then the slots go. */
	#release(): void {
		this.#show = null;
		this.#detach?.();
		this.#detach = null;
		this.#ring?.free();
		this.#ring = null;
		this.#stage = null;
	}

	#makeRing(): void {
		const stage = this.#stage;
		if (!stage || this.#ring || !this.#open) return;
		// A frame larger than this GPU's textures can never be copied: said before anything is decoded.
		const limit = stage.frameLimit();
		if (limit === null) return;
		const { width, height } = this.film;
		if (width > limit || height > limit) {
			this.#fail(`its frames are ${width} × ${height}, larger than this GPU’s ${limit} a side`);
			return;
		}
		this.#ring = new FrameRing<FrameSlot>(slotsFor(this.ringBytes, width, height), {
			make: () => stage.frameSlot(),
			write: (slot, image) => stage.writeFrameSlot(slot, image),
			free: (slot) => stage.freeFrameSlot(slot),
		});
	}

	/** A ring was made: what was wanted before it is wanted again (a frame asked for before the stage was there, or the
	 *  frame shown when the device was lost). */
	#again(): void {
		const mode = this.#mode;
		if (mode.kind === 'paused') {
			const frame = mode.target ?? this.shown;
			if (frame) this.#reach(frame, { jumping: mode.jumping, stepAsked: mode.stepAsked });
		} else if (mode.kind === 'playing' && mode.playhead)
			this.#want(mode.playhead, { playing: true });
	}

	/** Whether it is paused or playing: neither failed nor closed. */
	get #open(): boolean {
		return this.#mode.kind === 'paused' || this.#mode.kind === 'playing';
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
	#want(frame: Frame, { playing = false }: { playing?: boolean } = {}): void {
		const room = this.#ring ? framesAhead(this.#ring.slots) : AHEAD;
		this.decoder.want(frame, { ahead: Math.min(AHEAD, room), room, playing });
	}

	// ── failing ──

	#fail(reason: string): void {
		if (!this.#open) return;
		// The frame being reached stays named (`current`): the element's path opens on it.
		const at = this.current;
		this.#mode = { kind: 'failed', reason, at };
		this.#stopSpinner();
		this.decoder.close();
		this.#onFail(reason, at);
	}

	/** Whether a step or a seek asked now is still to be reached, answered once its frame has been read: one that is played
	 *  over meanwhile gives way to the clock. */
	#wanted(): () => boolean {
		const plays = this.#plays;
		return () => this.#open && plays === this.#plays;
	}

	/** Run `job` after every step and seek asked before it; a failure in it is the film's, said once. */
	#enqueue<T>(job: () => Promise<T | null>): Promise<T | null> {
		const run = this.#queue.then(job).catch((error: unknown) => {
			this.#fail(`the file could not be read (${errorText(error)})`);
			return null;
		});
		this.#queue = run;
		return run;
	}

	// ── reaching a frame ──

	#arrived(frame: Frame, image: VideoFrame): void {
		const ring = this.#ring;
		const mode = this.#mode;
		if (!ring || !this.#open) {
			image.close();
			return;
		}
		const cursor =
			(mode.kind === 'playing' ? mode.playhead : mode.kind === 'paused' ? mode.target : null) ??
			this.shown ??
			frame;
		let kept: boolean;
		try {
			kept = ring.offer(frame, image, cursor);
		} catch (error) {
			this.#fail(`a decoded frame could not be copied to the GPU (${errorText(error)})`);
			return;
		}
		if (!kept) return;
		this.#ready(frame);
	}

	/** `frame` is in the ring: paused, drawn when it is the frame wanted or, on a jump, near it. Playing, the next
	 *  animation frame draws what the clock names. */
	#ready(frame: Frame): void {
		const mode = this.#mode;
		if (mode.kind !== 'paused' || mode.target === null) return;
		if (frame.seq === mode.target.seq) this.#draw(frame);
		else if (mode.jumping && this.#near(frame, mode.target)) this.#draw(frame, { done: false });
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
	#draw(frame: Frame, { done = true }: { done?: boolean } = {}): void {
		const slot = this.#ring?.slotOf(frame);
		if (!slot || !this.#stage) return;
		this.#stage.showFrameSlot(slot);
		const previous = this.shown;
		this.shown = frame;
		const mode = this.#mode;
		this.#probe?.drawn(frame, previous, mode.kind === 'playing');
		this.#show?.(frame);
		if (!done || mode.kind !== 'paused') return;
		if (mode.stepAsked)
			this.#probe?.stepped(performance.now() - mode.stepAsked.at, mode.stepAsked.inRing);
		const landed = mode.target?.seq === frame.seq;
		this.#mode = { ...mode, target: landed ? null : mode.target, stepAsked: null };
		if (landed) this.#stopSpinner();
	}

	#stopSpinner(): void {
		if (this.#spinner !== null) clearTimeout(this.#spinner);
		this.#spinner = null;
		this.waiting = false;
	}

	/** Reach `frame`: drawn at once from the ring, else decoded, the old frame staying until it is, or, on a jump, one
	 *  near it. */
	#reach(
		frame: Frame,
		{
			jumping,
			stepAsked = null,
		}: { jumping: boolean; stepAsked?: { at: number; inRing: boolean } | null },
	): void {
		if (!this.#open) return;
		this.#mode = { kind: 'paused', target: frame, jumping, stepAsked };
		// No ring yet (the stage is not drawn): it is reached once one is made (`#again`), and nothing decoded before
		// then could be kept.
		const ring = this.#ring;
		if (!ring) return;
		if (ring.has(frame)) {
			this.#draw(frame);
			this.#want(frame);
			return;
		}
		this.#stopSpinner();
		this.#spinner = setTimeout(() => {
			const now = this.#mode;
			if (now.kind === 'paused' && now.target !== null) this.waiting = true;
		}, SPINNER_MS);
		this.#want(frame);
	}

	/** Show the frame the moment `seconds` falls in, exactly. Resolves with it once found (it is drawn when decoded); a
	 *  seek a later one replaced before its turn, or that was played over, resolves null. */
	seek(seconds: number): Promise<Frame | null> {
		const seq = ++this.#seekSeq;
		const wanted = this.#wanted();
		return this.#enqueue(async () => {
			if (seq !== this.#seekSeq || !wanted()) return null;
			const frame = await this.decoder.frameAt(seconds);
			if (frame === null || !wanted()) return null;
			this.#reach(frame, { jumping: true });
			return frame;
		});
	}

	/** Show the frame on unit `unit` of `base`: the frame whose nearest unit it is (`unitOf`, its inverse), else, where
	 *  no frame begins near it, the frame its start falls in. */
	seekUnit(unit: number, base: TimeBase): Promise<Frame | null> {
		const seq = ++this.#seekSeq;
		const wanted = this.#wanted();
		return this.#enqueue(async () => {
			if (seq !== this.#seekSeq || !wanted()) return null;
			const units = rebase(unit, base, { num: 1, den: this.film.resolution });
			let frame = await this.decoder.frameAt(units / this.film.resolution);
			if (frame !== null && this.unitOf(frame, base) < unit) {
				const next = await this.decoder.beside(frame, 1);
				if (next && this.unitOf(next, base) === unit) frame = next;
			}
			if (frame === null || !wanted()) return null;
			this.#reach(frame, { jumping: true });
			return frame;
		});
	}

	/** Show the frame `n` frames on (or back, `n` negative) from the one shown or being reached, once every step and seek
	 *  asked before it has landed. */
	step(n: number): Promise<Frame | null> {
		const asked = performance.now();
		const wanted = this.#wanted();
		return this.#enqueue(async () => {
			let at = this.current;
			if (at === null || !wanted()) return null;
			const sign: 1 | -1 = n < 0 ? -1 : 1;
			for (let i = 0; i < Math.abs(n); i += 1) {
				const next: Frame | null = await this.decoder.beside(at, sign);
				if (next === null) break;
				at = next;
			}
			if (!wanted()) return null;
			this.#reach(at, {
				jumping: false,
				stepAsked: { at: asked, inRing: this.#ring?.has(at) ?? false },
			});
			return at;
		});
	}

	// ── playing ──

	/** Playing starts, the element reading `seconds` at wall time `now` (ms) at `rate`, its sound heard `latency` seconds
	 *  after it is handed on: the reach in hand (a step, a seek) gives way to the clock, which starts where the element
	 *  was put (inside the frame shown) now, not at the first animation frame, which may come a frame's time later. */
	play(seconds: number, now: number, rate: number, latency: number): void {
		if (this.#mode.kind !== 'paused') return;
		this.#plays += 1;
		this.#probe?.played();
		this.#stopSpinner();
		this.#mode = { kind: 'playing', playhead: this.shown };
		this.latency = latency;
		this.#clock.observe(seconds, now, rate, true);
	}

	/** Playing stopped: the frame shown stays, and the next play starts the clock again from the element's reading. */
	pause(): void {
		if (this.#mode.kind === 'playing') this.#mode = RESTING;
		this.#clock.stop();
	}

	/** Each animation frame while playing, at `now` (ms), the element reading `seconds` at `rate`: the clock moved on
	 *  once (`moment`), and the frame it names drawn when the ring holds it, else the latest decoded before it, the
	 *  decoder sent on to it. */
	frame(now: number, seconds: number, rate: number): void {
		if (this.#mode.kind !== 'playing') return;
		this.#clock.observe(seconds, now, rate, true);
		this.#tick(this.#clock.advance(now, this.latency));
	}

	#tick(seconds: number): void {
		const frame = this.decoder.index.at(Math.round(seconds * this.film.resolution));
		if (frame === undefined) {
			// Its stretch of the table is not read yet: read once, and wanted when found.
			if (this.#finding) return;
			this.#finding = true;
			this.decoder
				.frameAt(seconds)
				.then((found) => {
					if (found && this.#mode.kind === 'playing') {
						this.#mode = { kind: 'playing', playhead: found };
						this.#want(found, { playing: true });
					}
				})
				.catch((error: unknown) => this.#fail(`the file could not be read (${errorText(error)})`))
				.finally(() => (this.#finding = false));
			return;
		}
		this.#mode = { kind: 'playing', playhead: frame };
		const shown = this.shown;
		const held = this.#ring?.has(frame) ?? false;
		const onShown = shown?.seq === frame.seq;
		this.#probe?.named(seconds, frame, held, onShown);
		if (onShown) return;
		const drawn = held ? frame : this.#latestBefore(frame);
		if (drawn) this.#draw(drawn);
		this.#want(frame, { playing: true });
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

	close(): void {
		if (this.#mode.kind === 'closed') return;
		this.#mode = { kind: 'closed' };
		this.#probe?.closed();
		this.#stopSpinner();
		this.decoder.close();
		this.#release();
		this.film.dispose();
	}
}
