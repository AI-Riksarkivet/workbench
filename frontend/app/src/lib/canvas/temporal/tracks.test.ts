import { describe, expect, it } from 'vitest';
import { packSegments, PRIM_HELD, PRIM_WORDS } from '#lib/gpu/labels/scene.ts';
import {
	boxAt,
	keyframeBeside,
	keyframeShown,
	presence,
	segmentsOf,
	tracksFrom,
	type Box,
	type Track,
	type TrackRow,
} from './tracks.ts';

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

	it('is interpolated linearly between two keyframes and held after its last', () => {
		expect(track && boxAt(track, 1)).toEqual({ x: 20, y: 0, width: 10, height: 10 });
		expect(track && boxAt(track, 7)).toEqual({ x: 100, y: 0, width: 10, height: 10 });
	});

	it('is absent before its first keyframe and from an outside keyframe to the next box, holding still toward it', () => {
		expect(track && boxAt(track, -1)).toBeNull();
		expect(track && boxAt(track, 3)).toEqual({ x: 40, y: 0, width: 10, height: 10 });
		expect(track && boxAt(track, 5)).toBeNull();
	});

	it('is present from the very frame of its first keyframe, three hours into a film, and not on the frame before', () => {
		// Frame 269,999 of a 25 fps film: float32 seconds read it back as frame 269,998, and a frame number is exact.
		const [late] = tracksFrom([kf('k0', 269_999, 0), kf('k1', 270_000, 80)]);
		if (!late) throw new Error('no track');
		expect(boxAt(late, 269_998)).toBeNull();
		expect(boxAt(late, 269_999)).toEqual({ x: 0, y: 0, width: 10, height: 10 });
		expect(keyframeBeside(late, 269_999, 1)?.id).toBe('k1');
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

/**
 * A track's box at frame `t` by the arithmetic the vertex shader does on the records `packSegments` packs
 * (`#lib/gpu/draw/shapes.vertex.wgsl`): each stretch's times as low and high words, subtracted in whole numbers, the
 * fraction and the mix in float32. The row it is drawn as, with it. This is a copy of the shader's arithmetic, so it
 * holds the packing to the rules and not the shader to this copy: only the browser suite's pixel test of a track's box
 * (`e2e/temporal.spec.ts`) catches the shader drifting from it.
 */
function drawnAt(track: Track, t: number): { row: number; box: Box } | null {
	const { words, floats, count } = packSegments(segmentsOf(track));
	const f32 = Math.fround;
	const unit = (at: number) => words[at + 4]! + words[at + 7]! * 2 ** 32;
	let drawn: { row: number; box: Box } | null = null;
	for (let r = 0; r < count; r += 2) {
		const at = r * PRIM_WORDS;
		const end = at + PRIM_WORDS;
		const held = ((words[at + 6]! >> 8) & PRIM_HELD) !== 0;
		const since = f32(t - unit(at));
		if (since < 0 || (!held && t - unit(end) >= 0)) continue;
		const f = held ? 0 : Math.min(1, Math.max(0, f32(since / f32(unit(end) - unit(at)))));
		const mix = (k: number) =>
			f32(floats[at + k]! + f32(f32(floats[end + k]! - floats[at + k]!) * f));
		// At most one stretch of a track holds a frame.
		expect(drawn).toBeNull();
		drawn = { row: words[at + 5]!, box: { x: mix(0), y: mix(1), width: mix(2), height: mix(3) } };
	}
	return drawn;
}

describe('a track drawn on the GPU', () => {
	it('is drawn by its stretches where boxAt puts it, as the keyframe standing for it, on every frame: before its first keyframe, between two, held toward an outside one, absent after it, and held after its last', () => {
		const [track] = tracksFrom([
			kf('k3', 3, 10, { y: 5 }),
			kf('k7', 7, 50, { y: 25, width: 30 }),
			kf('k9', 9, 50, { y: 25, width: 30 }),
			kf('k12', 12, 0, { width: 0, height: 0 }),
			kf('k15', 15, 80, { y: 1.5 }),
			kf('k16', 16, 90.25),
			// Two keyframes on one frame: the later of them is the one there.
			kf('k20', 20, 0),
			kf('k21', 20, 33),
		]);
		if (!track) throw new Error('no track');
		for (let t = 0; t <= 30; t += 1) {
			const want = boxAt(track, t);
			const got = drawnAt(track, t);
			if (want === null) {
				expect(got, `frame ${t}`).toBeNull();
				continue;
			}
			expect(got?.row, `frame ${t}`).toBe(keyframeShown(track, t)?.index);
			for (const key of ['x', 'y', 'width', 'height'] as const)
				expect(got?.box[key], `frame ${t} ${key}`).toBeCloseTo(want[key], 4);
		}
	});

	it('is drawn from the frame of its first keyframe past 2³² units, where a float32 time would miss it, and not on the frame before', () => {
		const [late] = tracksFrom([kf('k0', 2 ** 32 + 269_999, 0), kf('k1', 2 ** 32 + 270_000, 80)]);
		if (!late) throw new Error('no track');
		expect(drawnAt(late, 2 ** 32 + 269_998)).toBeNull();
		expect(drawnAt(late, 2 ** 32 + 269_999)?.box.x).toBe(0);
		expect(drawnAt(late, 2 ** 32 + 270_000)?.box.x).toBe(80);
	});
});
