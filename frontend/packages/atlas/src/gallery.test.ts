import { expect, test } from 'vitest';
import { layoutOf, Links, moved, shownOf } from './gallery.ts';

test('a gallery draws the rows in view and one each way, however many there are, and is never higher than a browser draws', () => {
	const layout = layoutOf(10_000_000, 716, 150);
	expect(layout.across).toBe(5);
	expect(layout.height).toBeLessThan(33_554_428);
	expect(layout.count % 5).toBe(0);
	const [from, to] = shownOf(layout, 100 * layout.row, 3 * layout.row);
	expect([from, to]).toEqual([99 * 5, 104 * 5]);
	expect(shownOf(layoutOf(3, 716, 150), 0, 900)).toEqual([0, 3]);
});

test('the keys walk by tile, row and page, and stop at the ends', () => {
	const layout = layoutOf(12, 716, 150);
	const from = (key: string, at: number) => moved(key, at, layout, 2 * layout.row);
	expect([from('ArrowRight', 0), from('ArrowDown', 3), from('PageDown', 0)]).toEqual([1, 8, 10]);
	expect([from('ArrowUp', 2), from('End', 0), from('Home', 7), from('a', 3)]).toEqual([
		0,
		11,
		0,
		null,
	]);
});

test('a picture is asked for once while a tile shows it, and one that failed again when it comes back into view', async () => {
	const links = new Links();
	let asked = 0;
	const picture = {
		key: 'a',
		sign: () =>
			++asked === 1 ? Promise.reject(new Error('busy')) : Promise.resolve({ url: '/a.png' }),
	};
	expect((await links.of(picture)).url).toBeNull();
	links.keep(['a', 'b']);
	expect(await links.of(picture)).toMatchObject({ url: null });
	links.keep(['b']);
	expect(await links.of(picture)).toEqual({ url: '/a.png' });
	expect(asked).toBe(2);
});
