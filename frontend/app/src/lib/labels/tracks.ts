/**
 * OBJECT TRACKS: one object followed through a video, the way CVAT's tracks work.
 *
 * A track is a reading of rows, not a store of its own: the rows that share a `group` are one object, and each carries
 * the frame it was marked on in `time_start`, its KEYFRAME. Between two keyframes the box is interpolated, so an annotator
 * marks the object where its motion changes and the frames between are computed. The annotation schema carries all of it
 * (`group`, `time_start`, the box), so a track needs no schema change.
 *
 * FRAMES, NOT SECONDS. Every moment here is a frame's number at the film's own frame rate (`@workbench/timeline/time-base`), so a
 * keyframe is on the frame the playhead is on exactly when the two numbers are equal: no tolerance decides it.
 *
 * LIFESPAN. A track appears at its first keyframe and stays until an OUTSIDE keyframe: one whose box has no area, which
 * says the object left the picture there. It is absent from an outside keyframe until the next keyframe with a box, and
 * after its last keyframe it stays where that keyframe put it, as CVAT's tracks do, until an outside keyframe ends it.
 * Before its first keyframe it is absent: a box there would label frames nobody marked.
 *
 * Boxes only. A polygon on a video is pinned to the one frame it was drawn on and is not interpolated: matching the
 * vertices of two polygons is a correspondence the person has not given.
 *
 * Where the box is on a frame is the drawing's (`boxAt`, `@workbench/image`). Pure: no engine, no DOM, no clock, so every
 * rule is checked without a decoded video.
 */
import type { Keyframe as DrawnKeyframe, Track as DrawnTrack } from '@workbench/image';
import type { AnnoRow } from './annotation-rows.ts';

/** One keyframe of a track, with what its row says of the object. */
export interface Keyframe extends DrawnKeyframe {
	id: string;
	group: string;
	label: string;
}

/** A track: one object, its keyframes in time order. */
export interface Track extends DrawnTrack<Keyframe> {
	label: string;
	/** Its first and last keyframe's frames. */
	from: number;
	to: number;
}

/** A row as this reads it; structural, so a test needs no Arrow table. */
export interface TrackRow {
	id: string;
	index: number;
	group: string;
	tStart: number | null;
	x: number | null;
	y: number | null;
	width: number | null;
	height: number | null;
	label: string;
	shape: string;
}

/** The rows read as tracks: every box with a group and a time, grouped, its keyframes in time order; tracks in the
 *  order they appear, so their lanes read down the page as the video plays. */
export function tracksFrom(rows: readonly TrackRow[]): Track[] {
	const byGroup = new Map<string, Keyframe[]>();
	for (const r of rows) {
		if (!r.group || r.tStart === null || r.shape !== 'bbox') continue;
		if (r.x === null || r.y === null || r.width === null || r.height === null) continue;
		const kf: Keyframe = {
			id: r.id,
			index: r.index,
			group: r.group,
			t: r.tStart,
			x: r.x,
			y: r.y,
			width: r.width,
			height: r.height,
			label: r.label,
			outside: r.width <= 0 || r.height <= 0,
		};
		const list = byGroup.get(r.group);
		if (list) list.push(kf);
		else byGroup.set(r.group, [kf]);
	}
	const out: Track[] = [];
	for (const [group, keyframes] of byGroup) {
		keyframes.sort((a, b) => a.t - b.t || a.id.localeCompare(b.id));
		const first = keyframes[0];
		const last = keyframes[keyframes.length - 1];
		if (!first || !last) continue;
		// The label of the first keyframe with one: a track relabelled part way is one object, named once.
		const label = keyframes.find((k) => k.label)?.label ?? '';
		out.push({ group, label, keyframes, from: first.t, to: last.t });
	}
	out.sort((a, b) => a.from - b.from || a.group.localeCompare(b.group));
	return out;
}

/** The stretches of frames a track is present, for its lane: from each keyframe with a box to the next outside one, the
 *  last running to frame `end`. */
export function presence(track: Track, end: number): { start: number; end: number }[] {
	const out: { start: number; end: number }[] = [];
	let open: number | null = null;
	for (const kf of track.keyframes) {
		if (!kf.outside && open === null) open = kf.t;
		else if (kf.outside && open !== null) {
			out.push({ start: open, end: kf.t });
			open = null;
		}
	}
	if (open !== null) out.push({ start: open, end: Math.max(open, end) });
	return out;
}

/**
 * The keyframe before (`direction` -1) or after (+1) frame `t`, for the transport's previous and next keyframe: a
 * keyframe on `t` is the one the playhead is on, and neither. Null where there is none that way.
 */
export function keyframeBeside(track: Track, t: number, direction: -1 | 1): Keyframe | null {
	if (direction < 0) {
		for (let i = track.keyframes.length - 1; i >= 0; i -= 1) {
			const kf = track.keyframes[i];
			if (kf && kf.t < t) return kf;
		}
		return null;
	}
	return track.keyframes.find((kf) => kf.t > t) ?? null;
}

/**
 * A fresh track id. Random rather than counted: two annotators working the same item would both mint `track-1`, and
 * their objects would merge on save, since sharing a group is what makes two rows one object.
 */
export function newTrackId(random: () => number = Math.random): string {
	return `trk-${Math.floor(random() * 0x100000000).toString(36)}`;
}

/** The rows as `tracksFrom` reads them: every row of a group with a time, its box where `boxOf` says. */
export function trackRows(
	rows: readonly AnnoRow[],
	boxOf: (index: number) => Pick<TrackRow, 'x' | 'y' | 'width' | 'height'>,
): TrackRow[] {
	return rows
		.filter((r) => r.group && r.tStart !== null)
		.map((r) => ({
			id: r.id,
			index: r.index,
			group: r.group,
			tStart: r.tStart,
			...boxOf(r.index),
			label: r.label,
			shape: r.shape,
		}));
}

/** The shapes of a film no track holds, each with the one frame it is drawn on (a polygon, a point). */
export function pinnedRows(
	rows: readonly AnnoRow[],
	tracks: readonly Track[],
): Map<number, number> {
	const tracked = new Set(tracks.flatMap((track) => track.keyframes.map((k) => k.index)));
	const pinned = new Map<number, number>();
	for (const r of rows)
		if (!tracked.has(r.index) && r.tStart !== null && r.shape !== 'segment' && r.shape !== 'tag')
			pinned.set(r.index, r.tStart);
	return pinned;
}
