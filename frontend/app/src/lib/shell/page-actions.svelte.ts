/**
 * What the open page offers to do now, which the command palette lists beside the places it goes to: each part of a page
 * hands over its own as it mounts (a dataset's status bar its Refresh, a panel its CSV, the labeling canvas its tools). One
 * that cannot be done now is offered with why, as everywhere in the app, never left out.
 */
import { untrack } from 'svelte';
import type { IconComponent } from './nav-config.ts';
import type { Shortcut } from './shortcuts.svelte.ts';

export interface PageAction {
	/** Its identity among the page's. */
	readonly key: string;
	readonly title: string;
	readonly icon: IconComponent;
	/** Why it cannot be done now; absent when it can. */
	readonly unavailable?: string | undefined;
	/** The key that does it without the palette. */
	readonly shortcut?: Shortcut;
	readonly run: () => void;
}

class PageActions {
	#offers = $state.raw<readonly { actions: () => readonly PageAction[] }[]>([]);

	/** Offer `actions` until the returned function is called; read again as what they are made of changes. */
	offer(actions: () => readonly PageAction[]): () => void {
		const mine = { actions };
		// Untracked: a part offers from an effect, which must not run again for another part's offer.
		this.#offers = [...untrack(() => this.#offers), mine];
		return () => {
			this.#offers = this.#offers.filter((offer) => offer !== mine);
		};
	}

	/** Every action offered now, in the order the page's parts mounted. */
	get all(): readonly PageAction[] {
		return this.#offers.flatMap((offer) => offer.actions());
	}
}

export const pageActions = new PageActions();
