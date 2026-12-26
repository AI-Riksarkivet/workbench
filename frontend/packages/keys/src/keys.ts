/**
 * The keyboard's keys, as a table says them: how a shortcut is declared, whether a key pressed is one, and how it is
 * printed. A surface declares its shortcuts once, as a table, and its handler asks {@link pressed} of that table's entries,
 * so what lists them, the buttons that name their key and what the key does are one list.
 *
 * A press is written `Mod+Shift+Z`: modifiers, then the key by its name (`KeyboardEvent.key`), a letter in upper case.
 * `Mod` is Ctrl, and Cmd too. `Digit` is any of 1 to 9.
 */
const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent);

export interface Shortcut {
	/** Each way of pressing it. */
	readonly press: readonly string[];
	/** What it does, in words, beginning with a capital. */
	readonly does: string;
}

const MODIFIERS = new Set(['Mod', 'Alt', 'Shift']);

function parts(press: string): { mods: ReadonlySet<string>; key: string } {
	const split = press === '+' ? ['+'] : press.split('+');
	const key = split.at(-1) === '' ? '+' : (split.at(-1) ?? '');
	return { mods: new Set(split.filter((part) => MODIFIERS.has(part))), key };
}

const letter = (key: string): boolean => /^[A-Z]$/.test(key);

/** Whether `e` is `press`. A letter is read whatever its case, and by its place on the keyboard where Alt is held, since
 *  Alt makes another character of it on some layouts; a digit by its place too. Shift is asked for only where the
 *  press names it, and so is Alt on a character that is no letter, which some layouts need it to type (`[`). */
function matches(e: KeyboardEvent, press: string): boolean {
	const { mods, key } = parts(press);
	if (mods.has('Mod') !== (e.ctrlKey || e.metaKey)) return false;
	if (mods.has('Shift') && !e.shiftKey) return false;
	const typed = key.length === 1 && !letter(key);
	if (mods.has('Alt') ? !e.altKey : e.altKey && !typed && key !== 'Digit') return false;
	if (key === 'Digit') return /^(?:Digit|Numpad)[1-9]$/.test(e.code) || /^[1-9]$/.test(e.key);
	if (letter(key)) return mods.has('Alt') ? e.code === `Key${key}` : e.key.toUpperCase() === key;
	return e.key === (key === 'Space' ? ' ' : key);
}

/** Whether the key `e` pressed is `shortcut`. */
export const pressed = (e: KeyboardEvent, shortcut: Shortcut): boolean =>
	shortcut.press.some((press) => matches(e, press));

const NAMES: Readonly<Record<string, string>> = {
	Mod: mac ? '⌘' : 'Ctrl',
	Alt: mac ? '⌥' : 'Alt',
	ArrowLeft: '←',
	ArrowRight: '→',
	ArrowUp: '↑',
	ArrowDown: '↓',
	Escape: 'Esc',
	Delete: 'Del',
	Backspace: '⌫',
	PageUp: 'Page Up',
	PageDown: 'Page Down',
	Digit: '1–9',
	'-': '−',
};

/** `press` as its keys are printed: `['Ctrl', 'Shift', 'Z']`. */
export function keycaps(press: string): string[] {
	const { mods, key } = parts(press);
	return [...['Mod', 'Alt', 'Shift'].filter((mod) => mods.has(mod)), key].map(
		(name) => NAMES[name] ?? name,
	);
}

const ARROWS = ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'];

/** Each way of pressing `shortcut` as its keys are printed. The four arrows are one key cap; `=` and `_`, the keys + and
 *  − stand on, pressed with and without Shift, are named by them alone. */
export function printed(shortcut: Shortcut): string[][] {
	const presses = shortcut.press.filter((press) => press !== '=' && press !== '_');
	const first = presses[0] ?? '';
	const held = first.slice(0, first.length - parts(first).key.length);
	return presses.length === ARROWS.length && ARROWS.every((key) => presses.includes(held + key))
		? [[...keycaps(first).slice(0, -1), ARROWS.map((key) => NAMES[key]).join(' ')]]
		: presses.map(keycaps);
}

/** `shortcut`'s first press in a line of text, as a tooltip names it: "Ctrl+S". */
export const keyText = (shortcut: Shortcut): string => keycaps(shortcut.press[0] ?? '').join('+');

/** `shortcut` as `aria-keyshortcuts` writes it (WAI-ARIA: `Control+Z Meta+Z`). */
export const ariaKeys = (shortcut: Shortcut): string =>
	shortcut.press
		.flatMap((press) => {
			const named = press.replace('Digit', '1').replace(/\+\+$|^\+$/, 'Plus');
			return named.includes('Mod')
				? [named.replace('Mod', 'Control'), named.replace('Mod', 'Meta')]
				: [named];
		})
		.join(' ');
