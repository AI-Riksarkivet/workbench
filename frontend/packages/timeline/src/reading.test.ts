import { tableFromArrays } from 'apache-arrow';
import { expect, it } from 'vitest';
import { answered } from './reading.svelte.ts';

const { signal } = new AbortController();

it('what an app’s function throws before it answers is said as what it rejects with is, and so is a table that cannot be read', async () => {
	const table = tableFromArrays({ time_start: Int32Array.of(4) });
	const why = new Error('no such day');
	const fails = (): never => {
		throw why;
	};
	const said = { ok: false, status: 0, detail: 'no such day' };
	const one = (): number => 1;
	expect(await answered(fails, signal, one, '')).toEqual(said);
	expect(await answered(() => Promise.reject(why), signal, one, '')).toEqual(said);
	expect(await answered(() => Promise.resolve(table), signal, fails, '')).toEqual(said);
	expect(await answered(() => Promise.resolve(table), signal, one, '')).toEqual({
		ok: true,
		data: 1,
	});
});
