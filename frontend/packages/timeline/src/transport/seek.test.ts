import { describe, expect, it } from 'vitest';
import { seekThrough, type SeekableMedia } from './seek.ts';

/** A media element as Chromium 159 is to a seek on a stream that starts late: a seek is cut at once at the length it
 *  states; what it states, and the events that say so, come later, in the order a test dispatches them. */
class Element extends EventTarget implements SeekableMedia {
	duration: number;
	/** Whether a seek is on its way: from a seek made until its `seeked`. */
	seeking = false;
	/** The seeks made on it. */
	seeks = 0;
	#time = 0;
	constructor(stated: number) {
		super();
		this.duration = stated;
	}
	get currentTime(): number {
		return this.#time;
	}
	set currentTime(t: number) {
		this.seeks += 1;
		this.seeking = true;
		this.#time = Math.min(t, this.duration);
	}
	/** The element reads on: it states `length`, and says so. */
	grows(length: number): void {
		this.duration = length;
		this.dispatchEvent(new Event('durationchange'));
	}
	/** The element's own events, `seeking` and `seeked` saying where the seek on its way stands. */
	fires(...events: string[]): void {
		for (const type of events) {
			if (type === 'seeking') this.seeking = true;
			if (type === 'seeked') this.seeking = false;
			this.dispatchEvent(new Event(type));
		}
	}
	/** Events of a seek made before the one on its way, delivered late: the element is still seeking after them. */
	firesEarlier(...events: string[]): void {
		for (const type of events) this.dispatchEvent(new Event(type));
	}
}

describe('a seek past the length an element states', () => {
	it('is made again once it lands and the element states more, whether it says so before or after the seek lands', () => {
		const before = new Element(3.03);
		seekThrough(before, 4.5);
		expect(before.currentTime).toBe(3.03);
		before.fires('seeking');
		before.grows(4.07);
		expect(before.currentTime).toBe(3.03);
		before.fires('seeked');
		expect(before.currentTime).toBe(4.07);
		before.fires('seeking', 'seeked');
		before.grows(4.88);
		expect(before.currentTime).toBe(4.5);

		const after = new Element(3.03);
		seekThrough(after, 4.5);
		after.fires('seeking', 'seeked');
		after.grows(4.99);
		expect(after.currentTime).toBe(4.5);
	});

	it('is made again when it was asked while another seek was still landing', () => {
		// Measured in the browser suite's Chromium under load: the playhead is on its way to 1 s when a seek to 4.6 s is
		// asked and cut at the 4.24 s stated; the first seek's `seeked` comes after that, then this seek's `seeking`, and
		// only then does the element state more.
		const el = new Element(4.24);
		el.currentTime = 1;
		seekThrough(el, 4.6);
		expect(el.currentTime).toBe(4.24);
		el.fires('seeked', 'seeking');
		el.grows(4.986667);
		el.fires('seeked');
		expect(el.currentTime).toBe(4.6);
	});

	it('takes no earlier seek’s events, delivered after it was made, for its own landing', () => {
		// A seek made while an earlier one's `seeking` and `seeked` are still queued: they arrive once this seek listens,
		// while this seek is still on its way; the element then states more, and only after that does this seek land.
		const el = new Element(3.03);
		el.currentTime = 1;
		seekThrough(el, 4.5);
		expect(el.seeks).toBe(2);
		el.firesEarlier('seeking', 'seeked');
		el.grows(4.99);
		// Not made again before its own landing: the playhead stays where the cut put it.
		expect([el.seeks, el.currentTime]).toEqual([2, 3.03]);
		el.fires('seeking', 'seeked');
		expect(el.currentTime).toBe(4.5);
	});

	it('is given up when another seek moves the playhead before the element states more', () => {
		const el = new Element(3.03);
		seekThrough(el, 4.5);
		el.currentTime = 1;
		el.fires('seeking', 'seeked');
		el.grows(4.99);
		expect(el.currentTime).toBe(1);
	});

	it('is made again a few times at the most, where each seek lands and the element states a little more each time and never enough', () => {
		const el = new Element(1);
		seekThrough(el, 100);
		for (let length = 2; length <= 30; length += 1) {
			el.fires('seeking', 'seeked');
			el.grows(length);
		}
		// The seek, then eight made again: each read on a stretch, and the playhead stays where the last one put it.
		expect([el.seeks, el.currentTime]).toEqual([9, 9]);
	});

	it('reaches its moment where the element states what one seek read in many small steps', () => {
		// Measured in the browser suite's Chromium at a one-minute load of 22 on 20 cores (`player.spec.ts`, the late
		// recording): a seek to 4.95 s cut at the 3.029 s stated, then the length stated a frame or two at a time, 3.045 s
		// to 3.301 s within 5 ms while that seek landed, and on to 4.99 s after it landed.
		const el = new Element(3.029333);
		seekThrough(el, 4.95);
		el.fires('seeking');
		for (const length of [3.045, 3.088, 3.109, 3.131, 3.173, 3.195, 3.28, 3.301]) el.grows(length);
		el.fires('seeked');
		el.fires('seeking');
		for (let length = 3.32; length < 4.99; length += 0.04) el.grows(length);
		el.grows(4.99);
		el.fires('seeked');
		expect(el.currentTime).toBe(4.95);
	});

	it('is one seek when it is not cut', () => {
		const el = new Element(4.99);
		seekThrough(el, 4.5);
		el.fires('seeking', 'seeked');
		el.grows(5);
		expect([el.currentTime, el.seeks]).toEqual([4.5, 1]);
	});
});
