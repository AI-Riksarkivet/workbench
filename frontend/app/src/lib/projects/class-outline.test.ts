import { expect, it } from 'vitest';
import {
	mayStandUnder,
	nest,
	outlined,
	parentOf,
	putUnder,
	tabbed,
	unnest,
	without,
	type OutlineRow,
} from './class-outline.ts';

type Row = OutlineRow & { name: string };
/** Rows as they are read: two spaces a level, `*` one that only groups. */
const rows = (text: string): Row[] =>
	text
		.trim()
		.split('\n')
		.map((line) => {
			const level = (line.trimEnd().length - line.trim().length) / 2;
			return {
				name: line.trim().replace('*', ''),
				...(level ? { level } : {}),
				...(line.includes('*') ? { group: true } : {}),
			};
		});
const said = (list: readonly Row[]): string =>
	list.map((r) => `${'  '.repeat(r.level ?? 0)}${r.name}${r.group ? '*' : ''}`).join('\n');
const LETTERS = rows('Letter*\n  Private\n    Love\n  Official\nSeal\nMap');

it('a class goes under another with all that stands under it, and out again beside it', () => {
	expect(said(putUnder(LETTERS, 5, 0))).toBe(
		'Letter*\n  Private\n    Love\n  Official\n  Map\nSeal',
	);
	expect(said(putUnder(LETTERS, 1, 5))).toBe('Letter*\n  Official\nSeal\nMap\n  Private\n    Love');
	// Beside the class it stood under, and not in front of its sisters, which would then stand under it.
	expect(said(unnest(LETTERS, 1))).toBe('Letter*\n  Official\nPrivate\n  Love\nSeal\nMap');
	expect(said(nest(LETTERS, 4))).toBe('Letter*\n  Private\n    Love\n  Official\n  Seal\nMap');
});

it('a class goes under none of its own branch, and none past the fifth level', () => {
	const deep = rows('a\n  b\n    c\n      d\n        e\nf\n  g');
	expect(mayStandUnder(deep, 1).map((i) => deep[i]?.name)).toEqual(['f']);
	expect(mayStandUnder(deep, 5).map((i) => deep[i]?.name)).toEqual(['a', 'b', 'c']);
	expect(putUnder(deep, 5, 3)).toBe(deep);
	expect(putUnder(deep, 0, 2)).toBe(deep);
	expect(nest(deep, 0)).toBe(deep);
	expect(unnest(deep, 0)).toBe(deep);
});

it('a class whose last one goes no longer only groups', () => {
	const one = rows('Letter*\n  Private\nSeal');
	expect(said(without(one, 1))).toBe('Letter\nSeal');
	expect(said(unnest(one, 1))).toBe('Letter\nPrivate\nSeal');
	expect(said(without(LETTERS, 0))).toBe('Seal\nMap');
});

it('Tab says where the row then is, and leaves the key where it moves nothing', () => {
	expect(tabbed(LETTERS, 0, false)).toBeNull();
	expect(tabbed(LETTERS, 0, true)).toBeNull();
	for (const [i, out] of [
		[1, true],
		[4, false],
		[2, true],
	] as const) {
		const next = tabbed(LETTERS, i, out);
		expect(next?.rows[next.at]?.name).toBe(LETTERS[i]?.name);
	}
});

it('a list of classes is outlined with each after the one it stands under', () => {
	const list = outlined([
		{ name: 'Love', parent: 'Private' },
		{ name: 'Letter' },
		{ name: 'Private', parent: 'Letter' },
		{ name: 'Lost', parent: 'Gone' },
	]);
	expect(said(list)).toBe('Letter\n  Private\n    Love\nLost');
	expect(parentOf(list, 2)).toBe(1);
});
