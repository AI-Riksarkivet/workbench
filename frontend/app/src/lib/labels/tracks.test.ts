import { describe, expect, it } from 'vitest';
import { keyframeBeside, presence, tracksFrom, type TrackRow } from './tracks.ts';

const kf = (id: string, t: number, x: number, over: Partial<TrackRow> = {}): TrackRow => ({
	id,
	index: Number(id.slice(1)),
	group: 'trk-a',
	tStart: t,
	x,
	y: 0,
	width: 10,
	height: 10,
	label: 'cart',
	shape: 'bbox',
	...over,
});

describe('a track', () => {
	const [track] = tracksFrom([
		kf('k2', 2, 40),
		kf('k0', 0, 0),
		kf('k4', 4, 40, { width: 0, height: 0 }),
		kf('k6', 6, 100),
	]);

	it('reads the rows of one group as its keyframes, in time order, ignoring a box with no time and other shapes', () => {
		const tracks = tracksFrom([
			kf('k0', 0, 0),
			kf('k1', 1, 0, { tStart: null }),
			kf('k2', 2, 0, { shape: 'polygon' }),
		]);
		expect(tracks.map((t) => t.keyframes.map((k) => k.id))).toEqual([['k0']]);
		expect(track?.keyframes.map((k) => k.t)).toEqual([0, 2, 4, 6]);
	});

	it('is present on its lane from each keyframe with a box to the next outside one', () => {
		expect(track && presence(track, 8)).toEqual([
			{ start: 0, end: 4 },
			{ start: 6, end: 8 },
		]);
	});
});

describe('the keyframe beside the playhead', () => {
	const [track] = tracksFrom([kf('k0', 0, 0), kf('k2', 2, 40), kf('k4', 4, 40)]);

	it('is the one before or after it, the one it is on being neither', () => {
		if (!track) throw new Error('no track');
		expect(keyframeBeside(track, 2, 1)?.id).toBe('k4');
		expect(keyframeBeside(track, 2, -1)?.id).toBe('k0');
		expect(keyframeBeside(track, 3, -1)?.id).toBe('k2');
	});

	it('is none past the first or the last', () => {
		if (!track) throw new Error('no track');
		expect(keyframeBeside(track, 0, -1)).toBeNull();
		expect(keyframeBeside(track, 4, 1)).toBeNull();
	});
});
