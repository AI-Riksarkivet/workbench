/**
 * An object followed through a film, as its box is drawn: keyframes, and between two of them a straight line. What rows
 * are one object, and what makes and edits a track, are the app's; this is only where its box is on each frame.
 *
 * Every moment is a whole unit of the film's own (a frame's number), so a keyframe is on the frame shown exactly when the
 * two numbers are equal. A track appears at its first keyframe and stays until an OUTSIDE one, which says the object left
 * the picture there; it is absent from then until the next keyframe with a box. Pure: no GPU, no DOM, no clock.
 */

/** Where an object is on one frame. */
export interface Keyframe extends Box {
	/** Its row in the table drawn. */
	index: number;
	/** The frame it marks, counted from 0. */
	t: number;
	/** The object left the picture here: the track is absent until its next keyframe with a box. */
	outside: boolean;
}

/** A track: one object, its keyframes in time order. */
export interface Track<K extends Keyframe = Keyframe> {
	group: string;
	keyframes: readonly K[];
}

/** A box with no identity: what a track evaluates to at a moment. */
export interface Box {
	x: number;
	y: number;
	width: number;
	height: number;
}

/**
 * Where the object is on frame `t`, or null where it is absent.
 *
 * Linear between the keyframe at or before `t` and the next one, because an annotator corrects by adding a keyframe and
 * a smoother curve would move the box in places they did not touch. Toward an outside keyframe the box holds still: the
 * object leaves at that moment, it does not shrink into it.
 */
export function boxAt(track: Track, t: number): Box | null {
	let before: Keyframe | undefined;
	let after: Keyframe | undefined;
	for (const kf of track.keyframes) {
		if (kf.t <= t) before = kf;
		else {
			after = kf;
			break;
		}
	}
	if (!before || before.outside) return null;
	const held = { x: before.x, y: before.y, width: before.width, height: before.height };
	if (!after || after.outside || t <= before.t) return held;
	const f = (t - before.t) / (after.t - before.t);
	return {
		x: before.x + (after.x - before.x) * f,
		y: before.y + (after.y - before.y) * f,
		width: before.width + (after.width - before.width) * f,
		height: before.height + (after.height - before.height) * f,
	};
}

/** One stretch of a track's life on the picture, as the GPU draws it (`docs/design/renderer.md` §4.4): from keyframe
 *  `row`'s frame `from` up to, not including, the next keyframe's `to` (null: held from there on), the box moving in a
 *  straight line from `a` to `b` (`b` is `a` where it holds still). */
export interface TrackSegment {
	row: number;
	from: number;
	to: number | null;
	a: Box;
	b: Box;
}

/**
 * The track as the stretches its box is drawn in: the rules of `boxAt` written once as data, so the shader that draws a
 * track evaluates a stretch and nothing else. A keyframe with a box opens one, toward the next keyframe when that has a
 * box too and held still otherwise; an outside keyframe opens none, and before the first keyframe there is none.
 */
export function segmentsOf(track: Track): TrackSegment[] {
	const out: TrackSegment[] = [];
	const keyframes = track.keyframes;
	for (let i = 0; i < keyframes.length; i += 1) {
		const kf = keyframes[i]!;
		if (kf.outside) continue;
		const next = keyframes[i + 1];
		const a = { x: kf.x, y: kf.y, width: kf.width, height: kf.height };
		const b =
			next && !next.outside ? { x: next.x, y: next.y, width: next.width, height: next.height } : a;
		out.push({ row: kf.index, from: kf.t, to: next ? next.t : null, a, b });
	}
	return out;
}

/** The keyframe that stands for the track on frame `t`: the last at or before it, whose stretch holds the playhead (the
 *  row its box is drawn as, and the one an edit of the track acts on), else its first. */
export function keyframeShown<K extends Keyframe>(track: Track<K>, t: number): K | undefined {
	return track.keyframes.findLast((k) => k.t <= t) ?? track.keyframes[0];
}
