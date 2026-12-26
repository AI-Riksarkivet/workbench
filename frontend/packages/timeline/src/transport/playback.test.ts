import { expect, it, vi } from 'vitest';
import { Playback } from './playback.svelte.ts';

// Asked of an element where neither says: there is none here.
vi.stubGlobal('HTMLVideoElement', class {});

it('the playhead is on the unit an app that keeps its cursor says, and on the frame drawn where none does', () => {
	const base = () => ({ num: 1, den: 25 });
	let cursor = 0;
	const kept = new Playback({ base, cursor: () => cursor, setCursor: (unit) => (cursor = unit) });
	const own = new Playback({ base });
	own.framed = true;
	for (const playback of [kept, own]) {
		playback.setCursor(7);
		expect([playback.unit, playback.cursor()]).toEqual([7, 7]);
	}
});
