/**
 * The ring of decoded frames (`docs/design/renderer.md` §4.3): each frame the decoder gives is copied once into a
 * texture of the ring and the browser's frame object is closed in the same callback, so no decoder surface is ever held.
 * The ring is bounded in bytes (`RING_BYTES`), its slots the budget over a frame's bytes (`slotBytes`); a third of them are
 * kept **behind** the playhead, because an annotator steps back all the time, so a step back inside the ring decodes
 * nothing. A frame that would fall outside the window about the playhead is closed without a copy.
 *
 * Generic over where a slot's pixels live (`SlotStore`): the stage's GPU textures in the app, plain objects in a test.
 */
import { before, type Frame } from './frames.ts';
import { slotBytes } from './planes.ts';

/** The ring's bound: 256 MiB, 86 frames at 1080p and 21 at 4K as planes, 32 and 8 as RGBA. */
export const RING_BYTES = 256 * 2 ** 20;

/** The least number of slots, whatever the budget: the frame shown, one behind and one ahead. */
const LEAST_SLOTS = 3;

/** How many slots a ring of `bytes` holds for frames of `width` × `height`, copied as `planes` (`slotBytes`). */
export const slotsFor = (bytes: number, width: number, height: number, planes: boolean): number =>
	Math.max(LEAST_SLOTS, Math.floor(bytes / Math.max(1, slotBytes(width, height, planes))));

/** Where a slot's pixels are kept: made when the ring needs a slot, written with a decoded frame (at once, or by the
 *  time what `write` returns settles), freed. */
export interface SlotStore<T> {
	make(): T | null;
	write(slot: T, frame: VideoFrame): void | Promise<void>;
	free(slot: T): void;
}

/** How many frames after the playhead's own a ring of `slots` keeps: the frames ahead it can have ready. */
export const framesAhead = (slots: number): number => slots - Math.floor(slots / 3) - 1;

/** What to do with a frame offered to a ring holding `held`, the playhead on `cursor`: keep it, and which held frame to
 *  let go of to make room (null when there is room). Pure. */
export function admit(
	held: readonly Frame[],
	incoming: Frame,
	cursor: Frame,
	slots: number,
): { keep: boolean; evict: Frame | null } {
	const behindCap = Math.floor(slots / 3);
	const aheadCap = slots - behindCap;
	const behind = held.filter((f) => before(f, cursor));
	const ahead = held.filter((f) => !before(f, cursor));
	const isBehind = before(incoming, cursor);
	const side = isBehind ? [...behind, incoming] : [...ahead, incoming];
	const cap = isBehind ? behindCap : aheadCap;
	// The farthest from the playhead on a side: the earliest behind it, the latest ahead of it.
	const farthest = (frames: readonly Frame[], behindSide: boolean): Frame | undefined =>
		frames.reduce<Frame | undefined>(
			(far, f) => (far === undefined || (behindSide ? before(f, far) : before(far, f)) ? f : far),
			undefined,
		);
	if (side.length > cap) {
		const far = farthest(side, isBehind);
		if (far === incoming) return { keep: false, evict: null };
		return { keep: true, evict: far ?? null };
	}
	if (held.length < slots) return { keep: true, evict: null };
	// This side has room but the ring is full: the other side holds more than its share (the playhead moved).
	const other = farthest(isBehind ? ahead : behind, !isBehind);
	return { keep: true, evict: other ?? null };
}

/** A frame the ring holds, or whose copy into its slot is under way (`ready` false). */
interface Held<T> {
	frame: Frame;
	slot: T;
	ready: boolean;
}

/** The ring: frames by their decode place (`seq`), each in a slot of the store. */
export class FrameRing<T> {
	readonly slots: number;
	readonly #store: SlotStore<T>;
	readonly #held = new Map<number, Held<T>>();
	/** Slots let go of, kept to be written again rather than made anew. */
	readonly #spare: T[] = [];
	/** Slots made and not freed: held, spare, or being written for a frame let go of meanwhile. */
	#count = 0;
	/** Let go of (`free`): a copy that ends now frees its slot. */
	#freed = false;

	constructor(slots: number, store: SlotStore<T>) {
		this.slots = slots;
		this.#store = store;
	}

	/** How many frames it holds or is copying. */
	get size(): number {
		return this.#held.size;
	}

	/** How many slots exist: what the ring's memory is. */
	get made(): number {
		return this.#count;
	}

	/** Whether `frame` is held, its copy ended: drawable. */
	has(frame: Frame): boolean {
		return this.#held.get(frame.seq)?.ready === true;
	}

	/** Whether `frame`'s copy into its slot is under way. */
	coming(frame: Frame): boolean {
		return this.#held.get(frame.seq)?.ready === false;
	}

	/** The slot holding `frame`, its copy ended, or null. */
	slotOf(frame: Frame): T | null {
		const held = this.#held.get(frame.seq);
		return held?.ready ? held.slot : null;
	}

	/** The frames held or being copied, in no order: what the decoder need not give again. */
	window(): Frame[] {
		return [...this.#held.values()].map((h) => h.frame);
	}

	/** The frames held, their copies ended, in no order. */
	frames(): Frame[] {
		return [...this.#held.values()].filter((h) => h.ready).map((h) => h.frame);
	}

	/**
	 * Offer the decoded `image` of `frame`, the playhead on `cursor`: copied into a slot when the window about the
	 * playhead takes it. Answers whether it was kept, or, for a copy that ends later, a promise of whether it is held when
	 * it ends, rejected with a copy's failure; the frame is closed once its copy ends, and one not kept at once. A copy
	 * that fails at once throws.
	 */
	offer(frame: Frame, image: VideoFrame, cursor: Frame): boolean | Promise<boolean> {
		let copying: Promise<void> | null = null;
		try {
			if (this.#held.has(frame.seq)) return true;
			const { keep, evict } = admit(this.window(), frame, cursor, this.slots);
			if (!keep) return false;
			// A slot for it: a spare one, a new one, or the evicted frame's when its copy has ended. Every slot being
			// copied into, the frame is turned away and the evicted one kept.
			const freesOne = evict !== null && this.has(evict);
			if (this.#spare.length === 0 && this.#count >= this.slots && !freesOne) return false;
			if (evict) this.#release(evict.seq);
			const slot = this.#slot();
			if (slot === null) return false;
			let wrote: void | Promise<void>;
			try {
				wrote = this.#store.write(slot, image);
			} catch (error) {
				// Not written: the slot is the ring's still, to be written with the next frame; the failure is the caller's.
				this.#spare.push(slot);
				throw error;
			}
			const held: Held<T> = { frame, slot, ready: !(wrote instanceof Promise) };
			this.#held.set(frame.seq, held);
			if (!(wrote instanceof Promise)) return true;
			copying = wrote;
			return this.#settle(held, wrote, image);
		} finally {
			if (copying === null) image.close();
		}
	}

	/** A spare slot, or a new one while fewer than `slots` exist. */
	#slot(): T | null {
		const spare = this.#spare.pop();
		if (spare !== undefined) return spare;
		if (this.#count >= this.slots) return null;
		const made = this.#store.make();
		if (made !== null) this.#count += 1;
		return made;
	}

	async #settle(held: Held<T>, copying: Promise<void>, image: VideoFrame): Promise<boolean> {
		try {
			await copying;
		} catch (error) {
			if (this.#held.get(held.frame.seq) === held) this.#held.delete(held.frame.seq);
			this.#giveBack(held.slot);
			throw error;
		} finally {
			image.close();
		}
		if (!this.#freed && this.#held.get(held.frame.seq) === held) {
			held.ready = true;
			return true;
		}
		this.#giveBack(held.slot);
		return false;
	}

	/** A slot no frame holds: spare, or freed once the ring is let go of. */
	#giveBack(slot: T): void {
		if (this.#freed) {
			this.#count -= 1;
			this.#store.free(slot);
		} else this.#spare.push(slot);
	}

	#release(seq: number): void {
		const held = this.#held.get(seq);
		if (!held) return;
		this.#held.delete(seq);
		// A slot being written goes back when its copy ends (`#settle`).
		if (held.ready) this.#spare.push(held.slot);
	}

	/** Forget every frame, keeping the slots to be written again. */
	empty(): void {
		// A Map visits each key once and skips one deleted before its turn: releasing as it goes is safe.
		for (const seq of this.#held.keys()) this.#release(seq);
	}

	/** Let every slot go: the device they were made on is gone, or the ring is put away. A slot being written is freed
	 *  when its copy ends. */
	free(): void {
		this.#freed = true;
		for (const held of this.#held.values()) {
			if (!held.ready) continue;
			this.#count -= 1;
			this.#store.free(held.slot);
		}
		for (const slot of this.#spare) {
			this.#count -= 1;
			this.#store.free(slot);
		}
		this.#held.clear();
		this.#spare.length = 0;
	}
}
