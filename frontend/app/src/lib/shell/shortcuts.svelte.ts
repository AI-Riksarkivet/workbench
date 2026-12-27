/**
 * The keyboard shortcuts the open page offers, which the one sheet lists (`shortcut-sheet.svelte`). A surface declares its
 * own as a table (`@workbench/keys`), which its handler asks, so the sheet and what the keys do are one list: a key
 * changed in the table is changed everywhere.
 */
import { untrack } from 'svelte';
import type { Shortcut } from '@workbench/keys';

export interface ShortcutGroup {
	readonly heading: string;
	/** What holds for the whole group, where it needs saying (when its keys are the page's). */
	readonly note?: string;
	readonly items: readonly Shortcut[];
}

/** What every page answers to. */
export const EVERYWHERE = {
	palette: { press: ['Mod+K'], does: 'Go to a place, or run what the page offers' },
	sheet: { press: ['?'], does: 'Show these shortcuts' },
	// The design system's own (`SIDEBAR_KEYBOARD_SHORTCUT`), which its sidebar answers to.
	sidebar: { press: ['Mod+B'], does: 'Open or collapse the sidebar' },
} as const satisfies Record<string, Shortcut>;

/** What the open page offers, handed over by its parts as they mount. */
class Offered {
	#offers = $state.raw<readonly { groups: () => readonly ShortcutGroup[] }[]>([]);
	/** Whether the sheet is open. */
	open = $state(false);

	/** Open the sheet, which is the page's: asked for in a popped-out panel's window, the page's comes in front. */
	show(): void {
		window.focus();
		this.open = true;
	}

	/** Offer `groups` until the returned function is called; read again as what they are made of changes. */
	offer(groups: () => readonly ShortcutGroup[]): () => void {
		const mine = { groups };
		// Untracked: a part offers from an effect, which must not run again for another part's offer.
		this.#offers = [...untrack(() => this.#offers), mine];
		return () => {
			this.#offers = this.#offers.filter((offer) => offer !== mine);
		};
	}

	/** Every group of the page in front, in the order its parts mounted, and what every page answers to last. One that two
	 *  parts offer (two graphs drawn) is listed once. */
	get groups(): readonly ShortcutGroup[] {
		const offered = [
			...this.#offers.flatMap((offer) => offer.groups()),
			{ heading: 'Everywhere', items: Object.values(EVERYWHERE) },
		].filter((group) => group.items.length > 0);
		return offered.filter(
			({ heading }, i) => offered.findIndex((group) => group.heading === heading) === i,
		);
	}
}

export const shortcuts = new Offered();
