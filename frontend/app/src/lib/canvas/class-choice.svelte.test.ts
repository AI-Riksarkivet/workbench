import { expect, it } from 'vitest';
import { ClassChoice } from './class-choice.svelte.ts';
import type { ClassDef } from './classes.ts';

const c = (name: string, parent: string | null = null, group = false): ClassDef => ({
	name,
	parent,
	group,
	colour: null,
	tools: [],
	required: false,
	meaning: '',
	example: null,
});
const TREE = [
	c('Letter', null, true),
	c('Private letter', 'Letter'),
	c('Love letter', 'Private letter'),
	c('Official letter', 'Letter'),
	c('Seal'),
];
const choice = (classes: ClassDef[], on?: string): ClassChoice =>
	new ClassChoice(() => ({ classes, offered: classes.filter((one) => !one.group) }), on);
const shown = (of: ClassChoice): string[] =>
	of.rows.map((row, i) => (i === of.at ? `[${row.of.name}]` : row.of.name));

it('a tree is walked by the arrows: a branch opened, entered, left and closed', () => {
	const list = choice(TREE);
	expect(shown(list)).toEqual(['[Letter]', 'Seal']);
	expect(list.key('Enter')).toBe('moved');
	expect(shown(list)).toEqual(['[Letter]', 'Private letter', 'Official letter', 'Seal']);
	list.key('ArrowRight');
	expect(shown(list)[1]).toBe('[Private letter]');
	list.key('ArrowRight');
	list.key('ArrowDown');
	expect(shown(list)).toEqual([
		'Letter',
		'Private letter',
		'[Love letter]',
		'Official letter',
		'Seal',
	]);
	list.key('ArrowLeft');
	expect(shown(list)[1]).toBe('[Private letter]');
	list.key('ArrowLeft');
	list.key('ArrowLeft');
	list.key('ArrowLeft');
	expect(shown(list)).toEqual(['[Letter]', 'Seal']);
});

it('it opens on the branch of the class it starts on, and Enter takes a class that may be chosen though others stand under it', () => {
	const list = choice(TREE, 'Private letter');
	expect(shown(list)).toEqual([
		'Letter',
		'[Private letter]',
		'Love letter',
		'Official letter',
		'Seal',
	]);
	expect(list.key('Enter')).toEqual({ name: 'Private letter' });
});

it('the only class at the top stands open as the list starts, whatever it starts on', () => {
	const one = [c('Document', null, true), c('Letter', 'Document'), c('Note', 'Letter')];
	for (const on of ['', 'gone']) expect(shown(choice(one, on))).toEqual(['[Document]', 'Letter']);
	expect(shown(choice([...one, c('Seal')], ''))).toEqual(['[Document]', 'Seal']);
});

it('a digit takes the same class whatever is open, and typing finds one at any level', () => {
	const list = choice(TREE);
	expect([...list.digits]).toEqual([
		['Private letter', 1],
		['Love letter', 2],
		['Official letter', 3],
		['Seal', 4],
	]);
	expect(list.key('3')).toEqual({ name: 'Official letter' });
	for (const key of 'love') list.key(key);
	expect(shown(list)).toEqual(['[Love letter]']);
	expect(list.rows[0]?.under).toBe('Letter › Private letter');
	expect(list.key('ArrowRight')).toBeNull();
	expect(list.key('Enter')).toEqual({ name: 'Love letter' });
});

it('a flat list leaves Right and Left to the field', () => {
	const list = choice([c('a'), c('b')]);
	expect([list.tree, list.key('ArrowRight'), list.key('ArrowUp')]).toEqual([false, null, 'moved']);
	expect(shown(list)).toEqual(['a', '[b]']);
});
