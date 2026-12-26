/**
 * A video's frames as its file lists them (the sample table, `docs/design/renderer.md` §4.3): for each frame its place
 * in decode order (`seq`), its presentation time and length as whole numbers of the track's own unit (`pts`,
 * `duration`, `resolution` of them a second), and whether decoding can start there (`key`). A frame is identified by
 * that entry, never by arithmetic on a rate: nothing here assumes its frames are evenly spaced, and two frames may share
 * a time (they are then told apart by their place in decode order).
 *
 * The table is read a group at a time (a GOP: a keyframe and the frames after it up to the next one, in decode order),
 * as the decoder reaches it, so a three-hour WebM is not read whole to show its first frame. `FrameIndex` holds the
 * groups read so far and answers, among them, which frame a moment shows and which frame comes before or after
 * another. Pure: no decoder, no file.
 */

/** One frame of the table. */
export interface Frame {
	/** Its place in decode order: unique in the file, and how its packet is found again. */
	readonly seq: number;
	/** Its presentation time, in whole units of the track's resolution, on the timeline the media element plays the file
	 *  on (the container's edit list applied). */
	readonly pts: number;
	/** How long it is shown, in the same units. */
	readonly duration: number;
	/** Whether decoding can start at it. */
	readonly key: boolean;
}

/** A group of frames: a keyframe and those after it in decode order up to the next keyframe. */
export interface Group {
	/** The keyframe's `seq`: the group's name. */
	readonly key: number;
	/** The next group's keyframe `seq`, or null when this group ends the file. */
	readonly next: number | null;
	/** Its frames in decode order, the keyframe first. */
	readonly frames: readonly Frame[];
}

/** Whether `a` is presented before `b`: by time, and by decode order between frames that share one. */
export const before = (a: Frame, b: Frame): boolean =>
	a.pts < b.pts || (a.pts === b.pts && a.seq < b.seq);

/** The order of presentation, as a comparator. */
const presentation = (a: Frame, b: Frame): number => a.pts - b.pts || a.seq - b.seq;

/** Whether a frame is presented: one that ends at or before the timeline's start is a frame an edit list trims (its
 *  decoder still needs it, as a reference). */
export const presented = (frame: Frame): boolean => frame.pts + frame.duration > 0;

/** A time in seconds as whole units of a track whose unit is `1 / resolution` s: mediabunny gives times as seconds,
 *  each an exact multiple of a unit, so the nearest whole number is the unit's own. */
export const unitsOf = (seconds: number, resolution: number): number =>
	Math.round(seconds * resolution);

/** Units of `resolution` as seconds. */
export const secondsOfUnits = (units: number, resolution: number): number => units / resolution;

/**
 * The groups read so far, and the frames they hold in presentation order. Groups are added as they are read, in any
 * order; a question about a frame outside them is answered `undefined`, which says "read more", never a guess.
 */
export class FrameIndex {
	readonly resolution: number;
	/** The `seq` of the file's first keyframe: where stepping back ends. */
	readonly firstKey: number;
	readonly #groups = new Map<number, Group>();
	/** Every frame read, in presentation order. */
	readonly #frames: Frame[] = [];
	readonly #groupOf = new Map<number, number>();

	constructor(resolution: number, firstKey: number) {
		if (!(resolution > 0))
			throw new RangeError(`a track's resolution is positive, not ${resolution}`);
		this.resolution = resolution;
		this.firstKey = firstKey;
	}

	/** The group named by its keyframe's `seq`, once read. */
	group(key: number): Group | undefined {
		return this.#groups.get(key);
	}

	/** The group a frame is in. */
	groupOf(frame: Frame): Group | undefined {
		const key = this.#groupOf.get(frame.seq);
		return key === undefined ? undefined : this.#groups.get(key);
	}

	/** Add a group as read. A group read before is left as it was. */
	add(group: Group): void {
		if (this.#groups.has(group.key)) return;
		if (group.frames[0]?.seq !== group.key)
			throw new RangeError(`group ${group.key} does not begin with its keyframe`);
		this.#groups.set(group.key, group);
		for (const frame of group.frames) this.#groupOf.set(frame.seq, group.key);
		// Merged into the frames from where its first one goes on, not sorted again: a group read on from the last is
		// merged with the few frames past its start (an open group's leading frames), and the table of a three-hour film
		// (270,000 frames, about 31 MiB, `docs/design/renderer.md` §4.2) is never sorted whole. Every group read is kept:
		// one asked about again is a lookup.
		// A frame that ends before the timeline's start (one an edit list trims) is decoded, never presented.
		const added = group.frames.filter(presented).sort(presentation);
		const first = added[0];
		if (first === undefined) return;
		const from = this.#place(first);
		const tail = this.#frames.splice(from);
		let i = 0;
		let j = 0;
		while (i < tail.length || j < added.length) {
			const a = tail[i];
			const b = added[j];
			if (b === undefined || (a !== undefined && before(a, b))) {
				if (a) this.#frames.push(a);
				i += 1;
			} else {
				this.#frames.push(b);
				j += 1;
			}
		}
	}

	/** How many frames have been read. */
	get size(): number {
		return this.#frames.length;
	}

	/** The frame with decode place `seq`, once read. */
	bySeq(seq: number): Frame | undefined {
		const key = this.#groupOf.get(seq);
		return key === undefined ? undefined : this.#groups.get(key)?.frames.find((f) => f.seq === seq);
	}

	/** Whether the stretch of presentation between `a` and `b` (both read) holds no frame that is not read: the groups
	 *  they are in, and every group between them in decode order, are read. Then the frame after `a` among those read is
	 *  the file's own next frame. */
	#joined(a: Frame, b: Frame): boolean {
		const ga = this.groupOf(a);
		const gb = this.groupOf(b);
		if (!ga || !gb) return false;
		let [from, to] = ga.key <= gb.key ? [ga, gb] : [gb, ga];
		while (from.key !== to.key) {
			if (from.next === null) return false;
			const next = this.#groups.get(from.next);
			if (!next) return false;
			from = next;
		}
		return true;
	}

	/** The place of `frame` among the frames read, in presentation order. */
	#place(frame: Frame): number {
		let lo = 0;
		let hi = this.#frames.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			const at = this.#frames[mid];
			if (at && before(at, frame)) lo = mid + 1;
			else hi = mid;
		}
		return lo;
	}

	/**
	 * The frame after `frame` in presentation order (`step` 1), or before it (`step` -1): `null` past either end of the
	 * file, `undefined` when the groups that hold it are not read yet.
	 */
	beside(frame: Frame, step: 1 | -1): Frame | null | undefined {
		const at = this.#place(frame);
		const other = this.#frames[at + step];
		const own = this.groupOf(frame);
		if (!own) return undefined;
		if (other === undefined) {
			// Past the frames read: the file's end only where no group follows (or, stepping back, precedes) this one.
			if (step === 1) return own.next === null ? null : undefined;
			return own.key === this.firstKey ? null : undefined;
		}
		return this.#joined(frame, other) ? other : undefined;
	}

	/**
	 * The frame shown at `units` (a time in the track's units): the last frame, in presentation order, that begins at
	 * or before it, among those read; `undefined` when the frames around that moment are not all read (the caller reads
	 * the group the moment falls in and asks again). Before the first frame of the file, the first frame.
	 */
	at(units: number): Frame | undefined {
		let lo = 0;
		let hi = this.#frames.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			const f = this.#frames[mid];
			if (f && f.pts <= units) lo = mid + 1;
			else hi = mid;
		}
		const found = this.#frames[lo - 1];
		const after = this.#frames[lo];
		if (!found) return after && this.beside(after, -1) === null ? after : undefined;
		const next = this.beside(found, 1);
		if (next === undefined) return undefined;
		return found;
	}
}
