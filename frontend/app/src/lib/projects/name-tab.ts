/** Tab in the name of a class in a list being edited puts it under the one before it, and Shift+Tab takes it out again,
 *  while the caret stands before the name, as in any outline. Anywhere else in it, and in a name just reached by Tab
 *  (whose text is then selected), the key goes on to the next field as ever. */
import { tick } from 'svelte';
import { tabbed, type OutlineRow } from './class-outline.ts';

export function onNameTab<R extends OutlineRow>(
	e: KeyboardEvent & { currentTarget: HTMLInputElement },
	rows: readonly R[],
	i: number,
	change: (rows: readonly R[]) => void,
): void {
	const field = e.currentTarget;
	if (e.key !== 'Tab' || e.ctrlKey || e.altKey || e.metaKey || field.value === '') return;
	if (field.selectionStart !== 0 || field.selectionEnd !== 0) return;
	const next = tabbed(rows, i, e.shiftKey);
	if (next === null) return;
	e.preventDefault();
	const list = field.closest('[data-class-rows]');
	change(next.rows);
	// The caret stays before the name, wherever its row now is.
	void tick().then(() => {
		const moved = list?.querySelectorAll<HTMLInputElement>('input[data-class-name]')[next.at];
		moved?.focus();
		moved?.setSelectionRange(0, 0);
	});
}
