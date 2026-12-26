import { expect, it } from 'vitest';
import { classColours } from './class-colours.ts';

it('classes take the colour a person chose for them, else their own, else the palette’s at their place', () => {
	const classes = [
		{ name: 'a', colour: '#123456' },
		{ name: 'b', colour: null },
		{ name: 'c', colour: '#654321' },
	];
	const chosen = new Map([
		['c', { colour: '#abcdef' }],
		['b', { opacity: 0.5 }],
		['unnamed', { colour: '#00ff00' }],
	]);
	expect([...classColours(classes, chosen)]).toEqual([
		['a', '#123456'],
		['b', '#3182bd'],
		['c', '#abcdef'],
		['unnamed', '#00ff00'],
	]);
});

it('a class under another has a colour of its own, whatever that one is set or chosen to be', () => {
	const classes = [
		{ name: 'letter', colour: '#123456' },
		{ name: 'private', colour: null, parent: 'letter' },
	];
	const chosen = new Map([['letter', { colour: '#abcdef' }]]);
	expect(
		[classColours(classes), classColours(classes, chosen)].map((c) => c.get('private')),
	).toEqual(['#3182bd', '#3182bd']);
});

it('twelve classes with no colour of their own have twelve colours', () => {
	const classes = Array.from({ length: 12 }, (_, i) => ({ name: `class ${i}`, colour: null }));
	expect(new Set(classColours(classes).values()).size).toBe(12);
});
