import { describe, expect, it } from 'vitest';
import type { Frame } from './frames.ts';
import { admit, FrameRing, framesAhead, slotsFor } from './ring.ts';

const frame = (n: number): Frame => ({ seq: n, pts: n * 512, duration: 512, key: n === 0 });

/** Frames `from` to `to`, inclusive. */
const run = (from: number, to: number): Frame[] =>
	Array.from({ length: to - from + 1 }, (_, i) => frame(from + i));

describe('admit', () => {
	it('keeps a frame while its side of the playhead has room: a third of the slots behind, the rest ahead', () => {
		// Nine slots: three behind the playhead at 10, six from it on.
		expect(admit(run(7, 9), frame(6), frame(10), 9)).toEqual({ keep: false, evict: null });
		expect(admit(run(8, 9), frame(7), frame(10), 9)).toEqual({ keep: true, evict: null });
		expect(admit(run(10, 15), frame(16), frame(10), 9)).toEqual({ keep: false, evict: null });
	});

	it('lets go of the farthest frame on a side for a nearer one', () => {
		// The playhead on 4, six frames held ahead (all its share): 9, nearer than 15, takes 15's place.
		expect(admit(run(10, 15), frame(9), frame(4), 9)).toEqual({ keep: true, evict: frame(15) });
	});

	it('when the playhead moved and the ring is full, lets go of the far side’s farthest frame', () => {
		// Full with 0..8, the playhead on 7: 0..6 are behind (over the three), so a frame ahead takes 0's slot.
		expect(admit(run(0, 8), frame(9), frame(7), 9)).toEqual({ keep: true, evict: frame(0) });
	});
});

describe('FrameRing', () => {
	/** A store of numbered slots, counting what was made and freed, and frames that close as a browser's do. */
	function setup(slots: number) {
		let made = 0;
		const written: number[] = [];
		const store = {
			make: () => ({ id: made++ }),
			write: (slot: { id: number }) => {
				written.push(slot.id);
			},
			free: () => {},
		};
		const image = () => {
			const frame = { closed: false, close: () => (frame.closed = true) };
			return frame;
		};
		return { ring: new FrameRing(slots, store), image, made: () => made, written };
	}

	it('copies each frame kept into one slot, closes every frame it is offered, and makes no more slots than it has', () => {
		const { ring, image, made } = setup(3);
		const offered = run(0, 5).map((f) => {
			const img = image();
			ring.offer(f, img as unknown as VideoFrame, frame(1));
			return img;
		});
		expect(offered.every((img) => img.closed)).toBe(true);
		expect(made()).toBe(3);
		expect(ring.made).toBe(3);
		expect(
			ring
				.frames()
				.map((f) => f.seq)
				.sort(),
		).toEqual([0, 1, 2]);
	});

	it('writes again a slot it let go of, rather than making one', () => {
		const { ring, image, made, written } = setup(3);
		for (const f of run(0, 2)) ring.offer(f, image() as unknown as VideoFrame, frame(1));
		ring.offer(frame(3), image() as unknown as VideoFrame, frame(3));
		expect(made()).toBe(3);
		expect(written).toEqual([0, 1, 2, 0]);
	});

	it('keeps the slot of a frame it could not write, for the next, and closes the frame', () => {
		let made = 0;
		let refuse = true;
		const store = {
			make: () => ({ id: made++ }),
			write: () => {
				if (refuse) throw new Error('the frame is not the slot’s size');
			},
			free: () => {},
		};
		const ring = new FrameRing(3, store);
		const img = { closed: false, close: () => (img.closed = true) };
		expect(() => ring.offer(frame(0), img as unknown as VideoFrame, frame(0))).toThrow(
			'not the slot’s size',
		);
		expect(img.closed).toBe(true);
		expect(ring.size).toBe(0);
		expect(ring.made).toBe(1);
		refuse = false;
		ring.offer(frame(1), { close: () => {} } as unknown as VideoFrame, frame(1));
		expect(made).toBe(1);
	});
});

describe('slotsFor', () => {
	it('is the budget over a frame’s bytes, 4 a pixel, at least three', () => {
		expect(slotsFor(256 * 2 ** 20, 1920, 1080)).toBe(32);
		expect(slotsFor(256 * 2 ** 20, 3840, 2160)).toBe(8);
		expect(slotsFor(1, 1920, 1080)).toBe(3);
	});
});

describe('framesAhead', () => {
	it('is the slots ahead of the playhead less its own frame', () => {
		// Nine slots: three behind, the playhead's own and five after it; 8 at 4K: two behind, its own and five.
		expect([framesAhead(9), framesAhead(8), framesAhead(32), framesAhead(3)]).toEqual([
			5, 5, 21, 1,
		]);
	});
});
