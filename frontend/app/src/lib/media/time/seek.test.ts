import { describe, expect, it } from 'vitest';
import { seekThrough, type SeekableMedia } from './seek.ts';

/** A media element as Chromium 159 is to a seek on a stream that starts late: a seek is cut at once at the length it
 *  states; what it states, and the events that say so, come later, in the order a test dispatches them. */
class Element extends EventTarget implements SeekableMedia {
	duration: number;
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
		this.#time = Math.min(t, this.duration);
	}
	/** The element reads on: it states `length`, and says so. */
	grows(length: number): void {
		this.duration = length;
		this.dispatchEvent(new Event('durationchange'));
	}
	fires(...events: string[]): void {
		for (const type of events) this.dispatchEvent(new Event(type));
	}
}

describe('a seek past the length an element states', () => {
	it('is made again once the element states more, whether it says so before or after the seek lands', () => {
		const before = new Element(3.03);
		seekThrough(before, 4.5);
		expect(before.currentTime).toBe(3.03);
		before.grows(4.07);
		expect(before.currentTime).toBe(4.07);
		before.fires('seeked');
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

	it('is given up when another seek moves the playhead before the element states more', () => {
		const el = new Element(3.03);
		seekThrough(el, 4.5);
		el.currentTime = 1;
		el.fires('seeking', 'seeked');
		el.grows(4.99);
		expect(el.currentTime).toBe(1);
	});

	it('is made again a few times at the most, where the element states a little more each time and never enough', () => {
		const el = new Element(1);
		seekThrough(el, 100);
		for (let length = 2; length <= 30; length += 1) el.grows(length);
		// The seek, then eight made again: each read on a stretch, and the playhead stays where the last one put it.
		expect([el.seeks, el.currentTime]).toEqual([9, 9]);
	});

	it('is one seek when it is not cut', () => {
		const el = new Element(4.99);
		seekThrough(el, 4.5);
		el.fires('seeking', 'seeked');
		el.grows(5);
		expect([el.currentTime, el.seeks]).toEqual([4.5, 1]);
	});
});
