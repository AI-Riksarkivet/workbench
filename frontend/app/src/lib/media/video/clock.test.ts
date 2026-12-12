import { describe, expect, it } from 'vitest';
import { SmoothedClock } from './clock.ts';

/** A clock playing at `rate` from `seconds`, started at wall time 0, its sound under way (the element's reading has
 *  moved, by a nanosecond, at 0). */
function playing(seconds: number, rate = 1): SmoothedClock {
	const clock = new SmoothedClock();
	clock.observe(seconds, 0, rate, false);
	clock.observe(seconds, 0, rate, true);
	clock.observe(seconds + 1e-9, 0, rate, true);
	return clock;
}

describe('SmoothedClock', () => {
	it('takes one moment an animation frame, the latency off, which every reader in that frame gets: a read moves nothing', () => {
		const latency = 0.04;
		// One clock read by the tick alone; one read by the strip as well, before and after the tick in each frame.
		const ticked = playing(0);
		const shared = playing(0);
		let drawn: number | null = null;
		for (let frame = 1; frame <= 120; frame += 1) {
			const now = frame * (1000 / 60);
			// The element's reading moves every other frame, some milliseconds behind, as Chromium's does.
			if (frame % 2 === 0) {
				ticked.observe((now - 8) / 1000, now, 1, true);
				shared.observe((now - 8) / 1000, now, 1, true);
			}
			// The strip drew before the tick this frame: the moment the last frame was drawn at.
			if (drawn !== null) expect(shared.moment).toBe(drawn);
			drawn = shared.advance(now, latency);
			// After it: the moment this frame is drawn at, the latency off.
			expect(shared.moment).toBe(drawn);
			expect(ticked.advance(now, latency)).toBe(drawn);
		}
		expect(drawn).toBeGreaterThan(1.9);
	});

	it('stands at where playing began until the element’s reading first moves, as the sound starts, then runs from that reading', () => {
		const clock = new SmoothedClock();
		clock.observe(4, 0, 1, false);
		clock.observe(4, 0, 1, true);
		// The sound takes 60 ms to start: its element's reading stands still meanwhile.
		clock.observe(4, 30, 1, true);
		expect(clock.advance(60)).toBe(4);
		// It moves: the clock runs from there, and 20 ms on is 20 ms further.
		clock.observe(4.004, 64, 1, true);
		expect(clock.advance(64)).toBeCloseTo(4.004, 6);
		expect(clock.advance(84)).toBeCloseTo(4.024, 6);
	});

	it('ahead of the element as its sound starts, slows to meet it within about 100 ms, never stepping back', () => {
		const clock = playing(1);
		// The element moved at the press, then stood still for 60 ms as its sound started, then went on: the clock ran
		// those 60 ms and is that much ahead of it.
		let last = 0;
		for (let now = 0; now <= 60; now += 1000 / 60) last = clock.advance(now);
		expect(last).toBeGreaterThan(1.05);
		let gap = Infinity;
		let previous = last;
		for (let now = 60 + 1000 / 60; now <= 180; now += 1000 / 60) {
			const element = 1 + (now - 60) / 1000;
			clock.observe(element, now, 1, true);
			const t = clock.advance(now);
			expect(t).toBeGreaterThanOrEqual(previous);
			previous = t;
			gap = t - element;
		}
		// 120 ms after the element went on, the clock is within 15 ms of it.
		expect(gap).toBeLessThan(0.015);
	});

	it('once started, is drawn toward the element as much from ahead as from behind: no lag from late readings', () => {
		const clock = playing(0, 2);
		// At 2×, a reading every animation frame, late by 0 or 16 ms of wall time in turn (as Chromium's are), for 3 s.
		let error = 0;
		let counted = 0;
		for (let frame = 1; frame <= 180; frame += 1) {
			const now = frame * (1000 / 60);
			const late = frame % 2 === 0 ? 16 : 0;
			clock.observe((2 * (now - late)) / 1000, now, 2, true);
			const t = clock.advance(now);
			if (frame > 120) {
				error += t - (2 * now) / 1000;
				counted += 1;
			}
		}
		// The readings are 16 ms of film late on average: the clock is no further behind than that.
		expect(error / counted).toBeGreaterThan(-0.02);
	});

	it('runs at the speed the element’s time actually moves, when that is off its rate (a host too busy for its sound)', () => {
		const clock = playing(0, 2);
		// At 2×, the element's time moves 1.9 s a second of the wall clock, read every animation frame.
		let last = 0;
		for (let frame = 1; frame <= 180; frame += 1) {
			const now = frame * (1000 / 60);
			clock.observe((1.9 * now) / 1000, now, 2, true);
			last = clock.advance(now) - (1.9 * now) / 1000;
		}
		// Three seconds on, the clock is with it, not ahead by what a pull toward it leaves (0.1 × 0.25 s).
		expect(Math.abs(last)).toBeLessThan(0.008);
	});

	it('runs on between the element’s readings at the wall clock times the rate', () => {
		const clock = playing(1, 2);
		// The element reads 1 s for 40 ms of wall time at 2×: the clock has run 80 ms on.
		expect(clock.advance(40)).toBeCloseTo(1.08, 6);
		clock.observe(1.1, 50, 2, true);
		expect(clock.advance(60)).toBeCloseTo(1.12, 6);
	});

	it('moves on evenly, never by a frame at once, while the element’s reading comes in steps, each late by 0 to 45 ms', () => {
		const clock = playing(0);
		let last = clock.advance(0);
		let most = 0;
		let least = Infinity;
		// Animation frames every 16.7 ms for 3 s; the element's reading changes every third one, to the time it had
		// handed on some milliseconds before, as Chromium's moves: here 0 to 45 ms behind, in turn.
		const behind = [0, 45, 10, 30, 0, 40];
		for (let frame = 1; frame <= 180; frame += 1) {
			const now = frame * (1000 / 60);
			const lag = behind[Math.floor(frame / 3) % behind.length] ?? 0;
			if (frame % 3 === 0) clock.observe(Math.max(0, now - lag) / 1000, now, 1, true);
			const t = clock.advance(now);
			most = Math.max(most, t - last);
			least = Math.min(least, t - last);
			last = t;
		}
		// A 30 fps frame lasts 33 ms: no step of the clock passes one.
		expect(most).toBeLessThan(0.025);
		expect(least).toBeGreaterThanOrEqual(0);
		// And it stays with the element: within its unevenness of the time at the end.
		expect(Math.abs(last - 3)).toBeLessThan(0.05);
	});

	it('never answers less while playing when the element’s reading steps back a little, and follows a seek at once', () => {
		const clock = playing(5);
		expect(clock.advance(100)).toBeCloseTo(5.1, 6);
		// The element says 5.09 s: behind what was answered, its own unevenness.
		clock.observe(5.09, 100, 1, true);
		const held = clock.advance(105);
		expect(held).toBeGreaterThanOrEqual(5.1);
		expect(clock.advance(120)).toBeGreaterThanOrEqual(held);
		// A seek a second back is followed at once.
		clock.observe(4.11, 130, 1, true);
		expect(clock.advance(130)).toBeCloseTo(4.11, 6);
	});

	it('takes the sound’s latency off while playing, never below where playing began', () => {
		const clock = playing(2);
		expect(clock.advance(0, 0.03)).toBe(2);
		expect(clock.advance(100, 0.03)).toBeCloseTo(2.07, 6);
		// Paused, the reading is the moment: no latency.
		clock.observe(2.5, 200, 1, false);
		expect(clock.advance(300, 0.03)).toBe(2.5);
	});

	it('takes off the media’s time the sound plays in its latency: at 2× twice the latency, at 0.5× half', () => {
		for (const rate of [0.5, 2]) {
			const clock = new SmoothedClock();
			clock.observe(2, 0, rate, true);
			// A second of wall time on: the element and the clock at 2 + rate; the sound heard is 30 ms of wall time
			// behind, which is 30 ms × rate of the film.
			clock.observe(2 + rate, 1000, rate, true);
			expect(clock.advance(1000, 0.03)).toBeCloseTo(2 + rate - 0.03 * rate, 6);
		}
	});

	it('told of a pause, plays again from where the element was put while paused, not on from where it stood', () => {
		const clock = playing(10);
		clock.observe(10, 0, 1, true);
		expect(clock.advance(0)).toBeCloseTo(10, 6);
		clock.stop();
		// Stepped back a frame while paused, and played again 150 ms later.
		clock.observe(9.975, 150, 1, true);
		expect(clock.advance(150)).toBeCloseTo(9.975, 6);
		clock.observe(9.976, 151, 1, true);
		expect(clock.advance(161)).toBeCloseTo(9.986, 6);
	});

	it('names no moment once stopped, until the next play has drawn its first frame: never the last play’s', () => {
		const clock = playing(10);
		expect(clock.advance(500)).toBeGreaterThan(10);
		clock.stop();
		expect(clock.moment).toBeNull();
		// Sought back to 2 s and played: until its first frame is drawn, the last play's moment is not named.
		clock.observe(2, 600, 1, true);
		expect(clock.moment).toBeNull();
		expect(clock.advance(600)).toBe(2);
		expect(clock.moment).toBe(2);
	});
});
