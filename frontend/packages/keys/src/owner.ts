/**
 * Whether a key pressed now belongs to what has the focus, not to the keys a page or a canvas takes from anywhere on it: a
 * form control (a field, a select, a contenteditable), anything inside a
 * menu, a listbox, a combobox or a dialog, or any open dialog or menu on the page. Those keys are the control's own (a
 * select's Page Down moves its choice), and a page's key fired under an open dialog would act behind it.
 *
 * A listbox that is a part of the page and no popup (the nodes of a graph drawn, `data-in-page`) owns only the keys it
 * takes for itself: the page's others are the page's wherever it stands and whether or not it has the focus.
 */

/** The fields of the focused element this reads. Structural, so it is answered without a browser. */
export interface FocusTarget {
	tagName: string;
	isContentEditable?: boolean;
	closest(selector: string): unknown;
}

const OWN_KEYS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
/** What stands over the page and owns its keys: a popover, a dialog, a menu, a list. A combobox counts only while its list
 *  is out: a closed one is a select's trigger (bits-ui gives every `Select.Trigger` the role), which a page may carry at
 *  all times. */
const OVERLAYS = [
	'[data-popover-content]',
	'[role="dialog"]',
	'[role="alertdialog"]',
	'[role="menu"]',
	'[role="listbox"]:not([data-in-page])',
	'[role="combobox"][aria-expanded="true"]',
	'dialog',
];
const IN_OVERLAY = OVERLAYS.join(', ');
/** What owns its keys, wherever it is: the same, and a select's trigger. */
const KEY_OWNERS = `${IN_OVERLAY}, [role="combobox"]`;
/** What, on the page, holds every key while it is open. A layer bits-ui is closing (`data-state="closed"`, kept in the
 *  page for its exit animation) holds none: a key pressed just after a popover closed is the page's. */
const OPEN_OWNERS = OVERLAYS.map((owner) => `${owner}:not([data-state="closed"])`).join(', ');
/** What a closed select, a few choices and a slider take: the keys that move them. */
const MOVED = '[role="combobox"], [role="radiogroup"], [role="slider"]';
const MOVES = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End']);

/** Whether ``target`` is a field, whose every key is its own. */
const isField = (target: FocusTarget): boolean =>
	OWN_KEYS.has(target.tagName) || target.isContentEditable === true;

/** True when the key belongs to ``target`` or to an open dialog or menu (``open``: one is on the page). */
export function keyBelongsElsewhere(target: FocusTarget | null, open: boolean): boolean {
	return open || (target !== null && (isField(target) || target.closest(KEY_OWNERS) !== null));
}

const targetOf = (e: KeyboardEvent): (Element & FocusTarget) | null =>
	e.target instanceof Element ? (e.target as Element & FocusTarget) : null;

/** Whether one is open in the document the key was pressed in: a popped-out panel's window has its own. */
const someOpen = (e: KeyboardEvent): boolean =>
	(e.view ?? window).document.querySelector(OPEN_OWNERS) !== null;

/** The same question for a key event in the page. */
export function keyIsTaken(e: KeyboardEvent): boolean {
	return keyBelongsElsewhere(targetOf(e), someOpen(e));
}

/** The same question for a key the canvas acts on from anywhere on its page. A closed select, a few choices and a slider
 *  take only the keys that move them, so a tool's letter works right after one of them was used. ``picking``: the canvas's
 *  own class picker is open, whose keys the canvas hands it. */
export function controlTakes(e: KeyboardEvent, picking = false): boolean {
	if (!picking && someOpen(e)) return true;
	const target = targetOf(e);
	return (
		target !== null &&
		(isField(target) ||
			target.closest(IN_OVERLAY) !== null ||
			(MOVES.has(e.key) && target.closest(MOVED) !== null))
	);
}
