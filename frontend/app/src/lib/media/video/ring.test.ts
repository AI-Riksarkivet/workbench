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

describe('FrameRing, a copy that ends later', () => {
	/** A store whose writes each wait for the test to end them, as a frame's planes are read (`VideoFrame.copyTo`). */
	function setup(slots: number) {
		let made = 0;
		const freed: number[] = [];
		const writes: { slot: number; end: () => void; fail: (e: Error) => void }[] = [];
		const store = {
			make: () => ({ id: made++ }),
			write: (slot: { id: number }) =>
				new Promise<void>((end, fail) => writes.push({ slot: slot.id, end, fail })),
			free: (slot: { id: number }) => freed.push(slot.id),
		};
		const image = () => {
			const img = { closed: false, close: () => (img.closed = true) };
			return img;
		};
		return { ring: new FrameRing(slots, store), image, made: () => made, writes, freed };
	}
	const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

	it('holds a frame only once its copy ends, closing it then, and says it is coming meanwhile', async () => {
		const { ring, image, writes } = setup(3);
		const img = image();
		const kept = ring.offer(frame(0), img as unknown as VideoFrame, frame(0));
		expect([ring.has(frame(0)), ring.coming(frame(0)), img.closed]).toEqual([false, true, false]);
		expect(ring.slotOf(frame(0))).toBeNull();
		writes[0]!.end();
		expect(await kept).toBe(true);
		expect([ring.has(frame(0)), ring.coming(frame(0)), img.closed]).toEqual([true, false, true]);
		expect(ring.frames()).toEqual([frame(0)]);
	});

	it('never writes a slot while its copy runs: a frame let go of before its copy ends gives its slot back after', async () => {
		const { ring, image, writes, made } = setup(3);
		// Three slots, one behind the playhead at 2: 0 and 1 are behind it, so 1, nearer, takes 0's place.
		const first = ring.offer(frame(0), image() as unknown as VideoFrame, frame(1));
		ring.offer(frame(1), image() as unknown as VideoFrame, frame(2));
		ring.offer(frame(2), image() as unknown as VideoFrame, frame(2));
		ring.offer(frame(3), image() as unknown as VideoFrame, frame(2));
		expect(made()).toBe(3);
		expect(ring.coming(frame(0))).toBe(false);
		// 0's slot is still being written: a fourth frame makes a slot rather than take it.
		writes[0]!.end();
		expect(await first).toBe(false);
		writes[1]!.end();
		writes[2]!.end();
		await settle();
		ring.offer(frame(4), image() as unknown as VideoFrame, frame(3));
		expect(writes.at(-1)!.slot).toBe(0);
	});

	it('gives back the slot of a copy that fails, closes its frame and rejects with the reason', async () => {
		const { ring, image, writes, made } = setup(3);
		const img = image();
		const kept = ring.offer(frame(0), img as unknown as VideoFrame, frame(0));
		writes[0]!.fail(new Error('the planes could not be read'));
		await expect(kept).rejects.toThrow('could not be read');
		expect([ring.has(frame(0)), ring.coming(frame(0)), img.closed]).toEqual([false, false, true]);
		ring.offer(frame(1), image() as unknown as VideoFrame, frame(1));
		expect([made(), writes[1]!.slot]).toEqual([1, 0]);
	});

	it('with every slot being copied into, keeps those frames and turns away a nearer one rather than drop both', () => {
		const { ring, image, made } = setup(3);
		// Three slots, the playhead on 5: 3 behind it, 5 and 6 ahead, each being copied.
		for (const n of [3, 5, 6]) ring.offer(frame(n), image() as unknown as VideoFrame, frame(5));
		// 4 is nearer the playhead than 3 behind it, but 3's slot is still being written: no slot for 4.
		const img = image();
		expect(ring.offer(frame(4), img as unknown as VideoFrame, frame(5))).toBe(false);
		expect([3, 5, 6].map((n) => ring.coming(frame(n)))).toEqual([true, true, true]);
		expect([img.closed, made()]).toEqual([true, 3]);
	});

	it('let go of with copies running, frees their slots as they end and holds nothing', async () => {
		const { ring, image, writes, freed } = setup(3);
		const kept = ring.offer(frame(0), image() as unknown as VideoFrame, frame(0));
		ring.free();
		expect(freed).toEqual([]);
		writes[0]!.end();
		expect(await kept).toBe(false);
		expect(freed).toEqual([0]);
		expect(ring.has(frame(0))).toBe(false);
	});
});

describe('slotsFor', () => {
	it('is the budget over a frame’s bytes, at least three: 4 a pixel as RGBA, 1.5 as planes', () => {
		expect(slotsFor(256 * 2 ** 20, 1920, 1080, false)).toBe(32);
		expect(slotsFor(256 * 2 ** 20, 3840, 2160, false)).toBe(8);
		expect(slotsFor(256 * 2 ** 20, 1920, 1080, true)).toBe(86);
		expect(slotsFor(256 * 2 ** 20, 3840, 2160, true)).toBe(21);
		expect(slotsFor(1, 1920, 1080, true)).toBe(3);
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
