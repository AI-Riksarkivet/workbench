/**
 * Whether a key pressed now belongs to what has the focus, not to the canvas's item-level keys (a reviewer's verdict,
 * Shift+A/F/R, and the walk's Page Up/Down): a form control (a field, a select, a contenteditable), anything inside a
 * menu, a listbox, a combobox or a dialog, or any open dialog or menu on the page. Those keys are the control's own (a
 * select's Page Down moves its choice), and an item-level key fired under an open dialog would act behind it.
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
/** What owns its keys, wherever it is: a menu, a listbox, a combobox, a dialog. */
const KEY_OWNERS =
	'[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]:not([data-in-page]), [role="combobox"], dialog';
/** What, on the page, holds every key while it is open. A combobox counts only while its list is out: a closed one is
 *  a select's trigger (bits-ui gives every `Select.Trigger` the role), which a page may carry at all times. A layer
 *  bits-ui is closing (`data-state="closed"`, kept in the page for its exit animation) holds none: a key pressed just
 *  after a popover closed is the page's. */
const OPEN_OWNERS = [
	'[role="dialog"]',
	'[role="alertdialog"]',
	'[role="menu"]',
	'[role="listbox"]:not([data-in-page])',
	'[role="combobox"][aria-expanded="true"]',
	'dialog',
]
	.map((owner) => `${owner}:not([data-state="closed"])`)
	.join(', ');

/** True when the key belongs to ``target`` or to an open dialog or menu (``open``: one is on the page). */
export function keyBelongsElsewhere(target: FocusTarget | null, open: boolean): boolean {
	if (open) return true;
	if (!target) return false;
	return (
		OWN_KEYS.has(target.tagName) ||
		target.isContentEditable === true ||
		target.closest(KEY_OWNERS) !== null
	);
}

/** The same question for a key event in the page. */
export function keyIsTaken(e: KeyboardEvent): boolean {
	const target = e.target instanceof Element ? (e.target as Element & FocusTarget) : null;
	return keyBelongsElsewhere(target, document.querySelector(OPEN_OWNERS) !== null);
}
