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
