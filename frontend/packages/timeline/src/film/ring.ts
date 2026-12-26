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

/** The ring's bound: 256 MiB, 32 frames at 1080p and 8 at 4K, each copied as RGBA, four bytes a pixel. */
export const RING_BYTES = 256 * 2 ** 20;

/** The bytes one frame's slot takes on the GPU. */
export const slotBytes = (width: number, height: number): number => width * height * 4;

/** The least number of slots, whatever the budget: the frame shown, one behind and one ahead. */
const LEAST_SLOTS = 3;

/** How many slots a ring of `bytes` holds for frames of `width` × `height` (`slotBytes`). */
export const slotsFor = (bytes: number, width: number, height: number): number =>
	Math.max(LEAST_SLOTS, Math.floor(bytes / Math.max(1, slotBytes(width, height))));

/** Where a slot's pixels are kept: made when the ring needs a slot, written with a decoded frame, freed. */
export interface SlotStore<T> {
	make(): T | null;
	write(slot: T, frame: VideoFrame): void;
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

/** The ring: frames by their decode place (`seq`), each in a slot of the store. */
export class FrameRing<T> {
	readonly slots: number;
	readonly #store: SlotStore<T>;
	readonly #held = new Map<number, { frame: Frame; slot: T }>();
	/** Slots let go of, kept to be written again rather than made anew. */
	readonly #spare: T[] = [];
	/** Slots made and not freed: held or spare. */
	#count = 0;

	constructor(slots: number, store: SlotStore<T>) {
		this.slots = slots;
		this.#store = store;
	}

	/** How many frames it holds. */
	get size(): number {
		return this.#held.size;
	}

	/** How many slots exist: what the ring's memory is. */
	get made(): number {
		return this.#count;
	}

	/** Whether `frame` is held: drawable. */
	has(frame: Frame): boolean {
		return this.#held.has(frame.seq);
	}

	/** The slot holding `frame`, or null. */
	slotOf(frame: Frame): T | null {
		return this.#held.get(frame.seq)?.slot ?? null;
	}

	/** The frames held, in no order: what the decoder need not give again. */
	frames(): Frame[] {
		return [...this.#held.values()].map((h) => h.frame);
	}

	/** Offer the decoded `image` of `frame`, the playhead on `cursor`: copied into a slot when the window about the
	 *  playhead takes it. Answers whether it was kept; the frame is closed either way, and a copy that fails throws. */
	offer(frame: Frame, image: VideoFrame, cursor: Frame): boolean {
		try {
			if (this.#held.has(frame.seq)) return true;
			const { keep, evict } = admit(this.frames(), frame, cursor, this.slots);
			if (!keep) return false;
			if (evict) this.#release(evict.seq);
			const slot = this.#slot();
			if (slot === null) return false;
			try {
				this.#store.write(slot, image);
			} catch (error) {
				// Not written: the slot is the ring's still, to be written with the next frame; the failure is the caller's.
				this.#spare.push(slot);
				throw error;
			}
			this.#held.set(frame.seq, { frame, slot });
			return true;
		} finally {
			image.close();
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

	#release(seq: number): void {
		const held = this.#held.get(seq);
		if (!held) return;
		this.#held.delete(seq);
		this.#spare.push(held.slot);
	}

	/** Forget every frame, keeping the slots to be written again. */
	empty(): void {
		// A Map visits each key once and skips one deleted before its turn: releasing as it goes is safe.
		for (const seq of this.#held.keys()) this.#release(seq);
	}

	/** Let every slot go: the device they were made on is gone, or the ring is put away. */
	free(): void {
		for (const { slot } of this.#held.values()) this.#store.free(slot);
		for (const slot of this.#spare) this.#store.free(slot);
		this.#count = 0;
		this.#held.clear();
		this.#spare.length = 0;
	}
}
