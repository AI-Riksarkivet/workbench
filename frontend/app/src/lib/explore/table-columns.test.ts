import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TableColumns } from './table-columns.svelte.ts';

const KEY = 'workbench-results-table-v3';
const offered = (...keys: string[]) => keys.map((key) => ({ key }));
let held: Map<string, string>;

beforeEach(() => {
	held = new Map();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => held.get(key) ?? null,
		setItem: (key: string, value: string) => held.set(key, value),
	});
});
afterEach(() => vi.unstubAllGlobals());

describe('the columns a table shows', () => {
	it('stand as the table has them until the reader chooses, and are kept as chosen', () => {
		const letters = new TableColumns(KEY, offered('title', 'volume', 'letter'), [
			'title',
			'volume',
		]);
		expect(letters.shownKeys).toEqual(['title', 'volume']);
		letters.toggle('letter');
		letters.toggle('title');
		letters.resize('volume', 120);
		letters.wrapText(true);

		const again = new TableColumns(KEY, offered('title', 'volume', 'letter'), ['title', 'volume']);
		expect(again.shownKeys).toEqual(['volume', 'letter']);
		expect([again.width('volume'), again.width('letter'), again.wrap]).toEqual([
			120,
			undefined,
			true,
		]);
		again.resize('volume', null);
		expect(again.width('volume')).toBeUndefined();
	});

	it('of another dataset are its own: a column hidden in one is hidden where it is met, and one never met is shown', () => {
		new TableColumns(KEY, offered('title', 'pages')).toggle('title');

		expect(new TableColumns(KEY, offered('title', 'seconds', 'duration')).shownKeys).toEqual([
			'seconds',
			'duration',
		]);
	});

	it.each(['{not json', '["title"]', '{"shown":{"title":"no"},"widths":{},"wrap":false}'])(
		'stand as the table has them where what is kept is no choice: %s',
		(kept) => {
			held.set(KEY, kept);
			expect(new TableColumns(KEY, offered('title')).shownKeys).toEqual(['title']);
		},
	);

	it('are chosen for the panel where the browser keeps nothing', () => {
		vi.stubGlobal('localStorage', undefined);
		const letters = new TableColumns(KEY, offered('title', 'volume'));
		letters.toggle('title');
		expect(letters.shownKeys).toEqual(['volume']);
	});
});
