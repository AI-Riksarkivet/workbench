import { expect, it } from 'vitest';
import { secondsOf, unitMiddle } from '../time-base.ts';
import { ElementTransport } from './element-transport.svelte.ts';
import { startOver, type TransportHost } from './transport.ts';

/** Films by their frame's length and how many they have: one is shown at its middle, where a step puts the clock. */
const FILMS = [24, 25, 30, 50, 60]
	.flatMap((fps) => [
		{ num: 1, den: fps },
		{ num: 1001, den: fps * 1000 },
	])
	.flatMap((base) => [2, 60, 150, 1001, 107_892].map((frames) => ({ base, frames })));

it('a film played on its last frame starts over, and on the frame before it shows the last, at every rate and length', () => {
	const wrong = FILMS.filter(({ base, frames }) => {
		const exact = secondsOf(frames, base);
		// A container keeps the length as it is, or to the millisecond.
		return [exact, Math.round(exact * 1000) / 1000].some((duration) => {
			const played = (at: number): number => {
				const el = { currentTime: at, duration };
				startOver(el, base);
				return el.currentTime;
			};
			const before = unitMiddle(frames - 2, base);
			return played(unitMiddle(frames - 1, base)) !== 0 || played(before) !== before;
		});
	});
	expect(wrong).toEqual([]);
});

it('at the very end of a film the shapes are drawn at its last frame', () => {
	let cursor = -1;
	const host = {
		element: () => ({ currentTime: 2, duration: 2 }) as HTMLMediaElement,
		base: () => ({ num: 1, den: 30 }),
		setCursor: (unit: number) => (cursor = unit),
	} as unknown as TransportHost;
	new ElementTransport(host, 'video').seeked();
	expect(cursor).toBe(59);
});
