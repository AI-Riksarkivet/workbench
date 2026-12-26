import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Arrivals } from './arrivals.ts';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test('chunks of a map read whole are shown together on a beat, and the last of them at once', () => {
	const shown: number[] = [];
	const arrivals = new Arrivals((ranges) => shown.push(ranges.length), {
		every: 250,
		oneATime: false,
	});
	arrivals.add([0, 1], true);
	vi.advanceTimersByTime(0);
	arrivals.add([1, 2], true);
	arrivals.add([2, 3], true);
	vi.advanceTimersByTime(249);
	expect(shown).toEqual([1]);
	vi.advanceTimersByTime(1);
	expect(shown).toEqual([1, 2]);
	arrivals.add([3, 4], true);
	arrivals.add([4, 5], false);
	vi.advanceTimersByTime(0);
	expect(shown).toEqual([1, 2, 2]);
});

test('a sampled map shows one chunk a task, and one stopped shows no more', () => {
	const shown: boolean[] = [];
	const arrivals = new Arrivals((_, last) => shown.push(last), { every: 250, oneATime: true });
	for (const at of [0, 1, 2]) arrivals.add([at, at + 1], at < 2);
	vi.advanceTimersToNextTimer();
	expect(shown).toEqual([false]);
	arrivals.stop();
	vi.runAllTimers();
	expect(shown).toEqual([false]);
});
