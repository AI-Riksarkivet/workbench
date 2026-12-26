import { describe, expect, it } from 'vitest';
import { packSegments, PRIM_HELD, PRIM_WORDS } from './scene.ts';
import { boxAt, keyframeShown, segmentsOf, type Box, type Keyframe, type Track } from './tracks.ts';

const kf = (index: number, t: number, x: number, over: Partial<Box> = {}): Keyframe => {
	const box = { x, y: 0, width: 10, height: 10, ...over };
	return { index, t, ...box, outside: box.width === 0 || box.height === 0 };
};
const trackOf = (...keyframes: Keyframe[]): Track => ({ group: 'trk-a', keyframes });

describe('a track', () => {
	const track = trackOf(
		kf(0, 0, 0),
		kf(2, 2, 40),
		kf(4, 4, 40, { width: 0, height: 0 }),
		kf(6, 6, 100),
	);

	it('is interpolated linearly between two keyframes and held after its last', () => {
		expect(boxAt(track, 1)).toEqual({ x: 20, y: 0, width: 10, height: 10 });
		expect(boxAt(track, 7)).toEqual({ x: 100, y: 0, width: 10, height: 10 });
	});

	it('is absent before its first keyframe and from an outside keyframe to the next box, holding still toward it', () => {
		expect(boxAt(track, -1)).toBeNull();
		expect(boxAt(track, 3)).toEqual({ x: 40, y: 0, width: 10, height: 10 });
		expect(boxAt(track, 5)).toBeNull();
	});

	it('is present from the very frame of its first keyframe, three hours into a film, and not on the frame before', () => {
		// Frame 269,999 of a 25 fps film: float32 seconds read it back as frame 269,998, and a frame number is exact.
		const late = trackOf(kf(0, 269_999, 0), kf(1, 270_000, 80));
		expect(boxAt(late, 269_998)).toBeNull();
		expect(boxAt(late, 269_999)).toEqual({ x: 0, y: 0, width: 10, height: 10 });
	});
});

/**
 * A track's box at frame `t` by the arithmetic the vertex shader does on the records `packSegments` packs
 * (`shapes.vertex.wgsl`): each stretch's times as low and high words, subtracted in whole numbers, the
 * fraction and the mix in float32. The row it is drawn as, with it. This is a copy of the shader's arithmetic, so it
 * holds the packing to the rules and not the shader to this copy: only the browser suite's pixel test of a track's box
 * catches the shader drifting from it.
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
		const track = trackOf(
			kf(3, 3, 10, { y: 5 }),
			kf(7, 7, 50, { y: 25, width: 30 }),
			kf(9, 9, 50, { y: 25, width: 30 }),
			kf(12, 12, 0, { width: 0, height: 0 }),
			kf(15, 15, 80, { y: 1.5 }),
			kf(16, 16, 90.25),
			// Two keyframes on one frame: the later of them is the one there.
			kf(20, 20, 0),
			kf(21, 20, 33),
		);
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
		const late = trackOf(kf(0, 2 ** 32 + 269_999, 0), kf(1, 2 ** 32 + 270_000, 80));
		expect(drawnAt(late, 2 ** 32 + 269_998)).toBeNull();
		expect(drawnAt(late, 2 ** 32 + 269_999)?.box.x).toBe(0);
		expect(drawnAt(late, 2 ** 32 + 270_000)?.box.x).toBe(80);
	});
});
