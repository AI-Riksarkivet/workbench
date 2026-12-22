import { describe, expect, it } from 'vitest';
import { ariaKeys, keycaps, pressed, printed } from './shortcuts.svelte.ts';

/** A key press as the browser tells it: the character it makes, the place it was made at, and what was held. */
const key = (
	typed: string,
	{ code = '', held = '' }: { code?: string; held?: string } = {},
): KeyboardEvent =>
	({
		key: typed,
		code,
		ctrlKey: held.includes('ctrl'),
		metaKey: held.includes('cmd'),
		altKey: held.includes('alt'),
		shiftKey: held.includes('shift'),
	}) as KeyboardEvent;

describe('whether a key pressed is a shortcut', () => {
	it.each([
		['Ctrl for Mod', key('s', { held: 'ctrl' }), 'Mod+S', true],
		['Cmd for Mod', key('s', { held: 'cmd' }), 'Mod+S', true],
		['a letter with Ctrl held', key('s', { held: 'ctrl' }), 'S', false],
		['a letter in capitals', key('A', { held: 'shift' }), 'A', true],
		['a letter without the Shift asked for', key('a'), 'Shift+A', false],
		['a letter Alt made another of', key('å', { code: 'KeyA', held: 'alt' }), 'Alt+A', true],
		['a letter with an Alt not asked for', key('j', { code: 'KeyJ', held: 'alt' }), 'J', false],
		['a sign typed with AltGr', key('[', { code: 'Digit8', held: 'alt' }), '[', true],
		['a digit on the number pad', key('End', { code: 'Numpad1' }), 'Digit', true],
		['the sign that joins a press', key('+'), '+', true],
		['the space bar', key(' '), 'Space', true],
	])('%s', (_what, event, press, is) => {
		expect(pressed(event, { press: [press], does: 'It' })).toBe(is);
	});
});

it('is printed by its keys’ names and written as assistive technology reads it', () => {
	expect(keycaps('Mod+Shift+ArrowLeft')).toEqual(['Ctrl', 'Shift', '←']);
	expect(printed({ press: ['+', '='], does: 'It' })).toEqual([['+']]);
	const along = ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'].map((to) => `Shift+${to}`);
	expect(printed({ press: along, does: 'It' })).toEqual([['Shift', '← ↑ → ↓']]);
	expect(ariaKeys({ press: ['Mod+Z', '+'], does: 'It' })).toBe('Control+Z Meta+Z Plus');
});
