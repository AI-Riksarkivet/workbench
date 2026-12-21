import { describe, expect, it } from 'vitest';
import { decide, flags, parseSteps, stepsAttr, type FitMeasure } from './fit.ts';

const item = (id: string, widths: number[], priorities: number[]): FitMeasure => ({
	id,
	widths,
	priorities,
});

describe('decide', () => {
	const time = item('time', [40, -12], [1]);
	const cut = item('cut', [120, 16], [2]);
	const action = item('action', [190, 110], [3]);
	const count = item('count', [150, 48], [9]);

	it('drops nothing where everything fits', () => {
		expect(decide(600, 10, [time, cut, action, count])).toEqual(
			new Map([
				['time', 0],
				['cut', 0],
				['action', 0],
				['count', 0],
			]),
		);
	});

	it('drops in priority order, and only as far as the row needs', () => {
		// 10 + 40 + 120 + 190 + 150 = 510: the time (−52) and the cut's words (−104) make 354.
		const stages = decide(360, 10, [count, action, cut, time]);
		expect(stages.get('time')).toBe(1);
		expect(stages.get('cut')).toBe(1);
		expect(stages.get('action')).toBe(0);
		expect(stages.get('count')).toBe(0);
	});

	it('takes an item through its steps one at a time, each at its own priority', () => {
		const chip = item('chip', [200, 64, -6], [5, 7]);
		const words = item('words', [120, 60], [1]);
		const stages = decide(150, 0, [chip, words]);
		// The words go first (1), then the chip truncates (5); folding it (7) is not needed: 64 + 60 = 124.
		expect(stages).toEqual(
			new Map([
				['chip', 1],
				['words', 1],
			]),
		);
		expect(decide(50, 0, [chip, words]).get('chip')).toBe(2);
	});

	it('breaks a tie of priorities by the order the items were declared', () => {
		const a = item('a', [100, 0], [1]);
		const b = item('b', [100, 0], [1]);
		expect(decide(150, 0, [a, b])).toEqual(
			new Map([
				['a', 1],
				['b', 0],
			]),
		);
	});

	it('restores what it dropped when there is room again, being a function of the width alone', () => {
		expect(decide(360, 10, [time, cut, action, count]).get('time')).toBe(1);
		expect(decide(800, 10, [time, cut, action, count]).get('time')).toBe(0);
	});

	it('takes every step and stops where nothing is left to give', () => {
		expect(decide(10, 0, [time, count])).toEqual(
			new Map([
				['time', 1],
				['count', 1],
			]),
		);
	});
});

describe('steps', () => {
	it('reads a declaration back as it was written', () => {
		const steps = parseSteps('icon:1,more:4');
		expect(steps).toEqual([
			{ kind: 'icon', priority: 1, floor: 0 },
			{ kind: 'more', priority: 4, floor: 0 },
		]);
		expect(stepsAttr(steps)).toBe('icon:1,more:4');
		expect(parseSteps('truncate:5:64')).toEqual([{ kind: 'truncate', priority: 5, floor: 64 }]);
	});

	it('refuses a step it does not know', () => {
		expect(() => parseSteps('shrink:1')).toThrow(TypeError);
	});

	it('flags what the steps taken so far ask of the item', () => {
		const steps = parseSteps('icon:1,short:2,more:4');
		expect(flags(steps, 0)).toEqual({ iconic: false, shortened: false, gone: false });
		expect(flags(steps, 1)).toEqual({ iconic: true, shortened: false, gone: false });
		expect(flags(steps, 3)).toEqual({ iconic: true, shortened: true, gone: true });
		expect(flags(parseSteps('truncate:5:64,hide:7'), 1)).toEqual({
			iconic: false,
			shortened: false,
			gone: false,
		});
	});
});
