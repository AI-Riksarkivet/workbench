import { describe, expect, it } from 'vitest';
import { Telling } from './telling.ts';

/** What is told of a paused playhead that stands on each of `units` in turn. */
const paused = (telling: Telling, ...units: number[]): number[] =>
	units.filter((unit) => telling.at(unit, true));

describe('what an app is told of the time', () => {
	it('is each unit the playhead comes to, once', () => {
		expect(paused(new Telling(), 0, 3, 3, 4)).toEqual([3, 4]);
	});

	it('is not where the app sent it, to a unit’s rounding, and is what is moved a unit from there after that', () => {
		const telling = new Telling();
		telling.send(11);
		expect(paused(telling, 11, 12)).toEqual([12]);
		telling.send(20);
		expect(paused(telling, 21, 20)).toEqual([20]);
	});

	it('is where the app sent it after all, once told of a frame shown on the way there', () => {
		const telling = new Telling();
		telling.send(20);
		expect(paused(telling, 18, 20)).toEqual([18, 20]);
	});

	it('leaves nothing awaited of a seek to where the playhead is', () => {
		const telling = new Telling();
		paused(telling, 11);
		telling.send(11);
		expect(paused(telling, 12)).toEqual([12]);
	});

	it('awaits it no more once the reader moved the playhead, or it plays', () => {
		const moved = new Telling();
		moved.send(11);
		moved.moved();
		expect(paused(moved, 11)).toEqual([11]);
		const played = new Telling();
		played.send(11);
		played.at(0, false);
		expect(paused(played, 12)).toEqual([12]);
	});
});
