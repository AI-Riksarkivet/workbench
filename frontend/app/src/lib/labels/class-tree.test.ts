import { describe, expect, it } from 'vitest';
import {
	branchOf,
	buttonsOf,
	choosable,
	classRows,
	foundRows,
	isTree,
	placesOf,
	standing,
	type DeclaredClass,
} from './class-tree.ts';

/** Letter > (Private letter > Love letter, Official letter), Seal: as the annotator lists them. */
const CLASSES = [
	{
		name: 'Letter',
		group: true,
		tools: ['bbox', 'tag'],
		meaning: 'Someone writes to someone.',
		transcribe: true,
		attributes: [{ name: 'hand', required: true }, { name: 'date' }],
	},
	{ name: 'Private letter', parent: 'Letter', attributes: [{ name: 'hand', required: false }] },
	{ name: 'Love letter', parent: 'Private letter', tools: ['text'], transcribe: false },
	{ name: 'Official letter', parent: 'Letter', meaning: 'From an office.' },
	{ name: 'Seal' },
];
const named = (names: string[]): DeclaredClass[] => names.map((name) => ({ name }));

it('a class takes what it says nothing of from the nearest class above it that says it', () => {
	const by = new Map(standing(CLASSES).map((c) => [c.name, c]));

	expect(by.get('Private letter')).toMatchObject({
		tools: ['bbox', 'tag'],
		transcribe: true,
		meaning: 'Someone writes to someone.',
		meaningOf: 'Letter',
		// Its own word on an attribute stands in place of the one above it.
		attributes: [{ name: 'hand', required: false }, { name: 'date' }],
	});
	expect(by.get('Love letter')).toMatchObject({
		tools: ['text'],
		transcribe: false,
		meaningOf: 'Letter',
	});
	expect(by.get('Official letter')).toMatchObject({ meaning: 'From an office.', meaningOf: null });
	expect(by.get('Seal')).toMatchObject({
		tools: [],
		transcribe: false,
		meaning: '',
		attributes: [],
	});
	expect(choosable(CLASSES).map((c) => c.name)).not.toContain('Letter');
	expect([...branchOf(CLASSES, 'Private letter')]).toEqual(['Private letter', 'Love letter']);
	expect(placesOf(CLASSES).get('Love letter')?.path).toEqual([
		'Letter',
		'Private letter',
		'Love letter',
	]);
});

describe('the rows of a list of classes', () => {
	const rows = (offered: string[], open: string[] = []) =>
		classRows(
			CLASSES,
			CLASSES.filter((c) => offered.includes(c.name)),
			new Set(open),
		).map((r) => [r.of.name, r.level, r.offered, r.open]);

	it('are a branch’s while it is open, one that leads to nothing offered left out', () => {
		expect(rows(['Love letter', 'Seal'])).toEqual([
			['Letter', 0, false, false],
			['Seal', 0, true, null],
		]);
		expect(rows(['Love letter', 'Official letter'], ['Letter', 'Private letter'])).toEqual([
			['Letter', 0, false, true],
			['Private letter', 1, false, true],
			['Love letter', 2, true, null],
			['Official letter', 1, true, null],
		]);
	});

	it('are the flat list as it is, where none stands under another', () => {
		const flat = named(['a', 'b']);
		expect(isTree(flat)).toBe(false);
		expect(classRows(flat, flat, new Set()).map((r) => [r.of.name, r.open])).toEqual([
			['a', null],
			['b', null],
		]);
	});
});

it('typing finds a name’s start first, then what a name holds, then what stands under one that does', () => {
	const flat = named(['stamp', 'seal', 'postscript', 'signature']);
	expect(foundRows(flat, flat, 'st').map((r) => r.of.name)).toEqual(['stamp', 'postscript']);

	const seals = [{ name: 'seal' }, { name: 'wax', parent: 'seal' }, { name: 'broken seal' }];
	expect(foundRows(seals, seals, 'seal').map((r) => r.of.name)).toEqual([
		'seal',
		'broken seal',
		'wax',
	]);

	const found = foundRows(CLASSES, choosable(CLASSES), 'PRIV');
	expect(found.map((r) => [r.of.name, r.under])).toEqual([
		['Private letter', 'Letter'],
		['Love letter', 'Letter › Private letter'],
	]);
});

it('a tree’s first nine classes have a button each, and one chosen past them', () => {
	const ten = named(Array.from({ length: 12 }, (_, i) => `c${i}`));
	expect(buttonsOf(ten, false)).toHaveLength(12);
	expect(buttonsOf(ten, true, ['c11']).map((c) => c.name)).toEqual([
		...ten.slice(0, 9).map((c) => c.name),
		'c11',
	]);
});
