import { describe, expect, it } from 'vitest';
import { FrameIndex, type Frame, type Group } from './frames.ts';

/** A group keyed at `key`, its frames given as [seq, pts] in decode order, each `duration` long. */
const group = (
	key: number,
	next: number | null,
	frames: [number, number][],
	duration = 512,
): Group => ({
	key,
	next,
	frames: frames.map(([seq, pts]) => ({ seq, pts, duration, key: seq === key })),
});

// An H.264 film at 15360 units a second, 30 fps (512 units a frame), B-frames: decode order I P B B, presented I B B P.
const first = group(0, 4, [
	[0, 0],
	[1, 1536],
	[2, 512],
	[3, 1024],
]);
const second = group(4, null, [
	[4, 2048],
	[5, 3584],
	[6, 2560],
	[7, 3072],
]);

describe('FrameIndex', () => {
	it('names the frame a moment falls in from the table, whatever order the frames were decoded in', () => {
		const index = new FrameIndex(15360, 0);
		index.add(first);
		index.add(second);
		expect(index.at(0)?.seq).toBe(0);
		expect(index.at(511)?.seq).toBe(0);
		expect(index.at(512)?.seq).toBe(2);
		expect(index.at(1536)?.seq).toBe(1);
		expect(index.at(3584 + 400)?.seq).toBe(5);
	});

	it('steps in presentation order across groups, and says null at either end of the file', () => {
		const index = new FrameIndex(15360, 0);
		index.add(second);
		index.add(first);
		const at = (seq: number): Frame => index.bySeq(seq) as Frame;
		expect(index.beside(at(1), 1)?.seq).toBe(4);
		expect(index.beside(at(4), -1)?.seq).toBe(1);
		expect(index.beside(at(0), -1)).toBeNull();
		expect(index.beside(at(5), 1)).toBeNull();
	});

	it('answers undefined, not a guess, where the group beside is not read', () => {
		const index = new FrameIndex(15360, 0);
		index.add(first);
		expect(index.beside(index.bySeq(1) as Frame, 1)).toBeUndefined();
		// The last frame read is presented last: whether a later moment is still on it waits for the next group.
		expect(index.at(1536)).toBeUndefined();
		const later = new FrameIndex(15360, 0);
		later.add(second);
		expect(later.beside(later.bySeq(4) as Frame, -1)).toBeUndefined();
	});

	it('tells apart two frames at one time by their decode order, and steps through both', () => {
		const index = new FrameIndex(15360, 0);
		index.add(
			group(0, null, [
				[0, 0],
				[1, 512],
				[2, 512],
				[3, 1024],
			]),
		);
		const one = index.bySeq(1) as Frame;
		expect(index.beside(one, 1)?.seq).toBe(2);
		expect(index.beside(index.bySeq(2) as Frame, -1)?.seq).toBe(1);
		// The moment both begin shows the later of the two, as a player presents them in turn.
		expect(index.at(512)?.seq).toBe(2);
	});

	it('leaves out of presentation the frames an edit list trims before the timeline’s start', () => {
		const index = new FrameIndex(15360, 0);
		index.add(
			group(0, null, [
				[0, -1024],
				[1, -512],
				[2, 0],
				[3, 512],
			]),
		);
		expect(index.at(0)?.seq).toBe(2);
		expect(index.beside(index.bySeq(2) as Frame, -1)).toBeNull();
		expect(index.at(-5000)?.seq).toBe(2);
	});

	it('keeps only the groups nearest the playhead when pruned', () => {
		const index = new FrameIndex(15360, 0);
		index.add(first);
		index.add(second);
		index.prune([index.bySeq(5) as Frame], 1);
		expect(index.group(0)).toBeUndefined();
		expect(index.group(4)).toBeDefined();
		expect(index.size).toBe(4);
	});

	it('never forgets the group a frame it is pruned about is in, past a burst of one-frame groups beside it', () => {
		// A group of 60 frames (no B-frames), then 30 groups of one frame each.
		const index = new FrameIndex(30, 0);
		const long: [number, number][] = Array.from({ length: 60 }, (_, i) => [i, i]);
		index.add(group(0, 60, long, 1));
		for (let k = 60; k < 90; k += 1) index.add(group(k, k + 1 < 90 ? k + 1 : null, [[k, k]], 1));
		const late = index.bySeq(58) as Frame;
		index.prune([late], 24);
		expect(index.group(0)).toBeDefined();
		expect(index.groupOf(late)?.key).toBe(0);
		// The rest kept are the one-frame groups nearest its frames: 60 to 82.
		expect(index.group(82)).toBeDefined();
		expect(index.group(83)).toBeUndefined();
	});

	it('keeps the groups of every frame it is pruned about, the shown one and the one wanted', () => {
		const index = new FrameIndex(15360, 0);
		index.add(first);
		index.add(second);
		index.prune([index.bySeq(1) as Frame, index.bySeq(6) as Frame], 1);
		expect(index.group(0)).toBeDefined();
		expect(index.group(4)).toBeDefined();
	});
});
