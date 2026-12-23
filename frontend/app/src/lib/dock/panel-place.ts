/**
 * Where the reader is in each of the dock's panels, kept over a change of the arrangement they did not ask to move them
 * in: the library mounts a panel again when the split around it comes or goes (a lone panel beside which the inspector
 * opens or closes), and draws none but the maximized one while there is one; and a panel mounted afresh is scrolled to
 * its top and has lost the focus. What a panel draws is its module's, so it draws the same elements again, and each is
 * found by its place among them. One that reads otherwise by then (a maximized Atlas listed other rows in Results) is
 * another, seen from its top.
 */
import type { Id } from 'horizon-layout';

/** An element of a panel: where it is in it, and what it reads. */
interface Found {
	path: number[];
	text: string | null;
}

interface Kept {
	panel: HTMLElement;
	scrolled: (Found & { top: number; left: number })[];
	focus: (Found & { seen: boolean }) | null;
}

const PANEL = '[data-dock-panel]';

/** `el` as it is found again under `root`: by the index of each ancestor among its siblings, from the top. */
function found(root: Element, el: Element): Found {
	const path: number[] = [];
	for (let at: Element = el; at !== root && at.parentElement !== null; at = at.parentElement)
		path.unshift([...at.parentElement.children].indexOf(at));
	return { path, text: el.textContent };
}

function find(root: Element, { path, text }: Found): Element | undefined {
	const el = path.reduce<Element | undefined>((at, i) => at?.children[i], root);
	return el?.textContent === text ? el : undefined;
}

/** The places kept for one dock's panels, by the panel. */
export class PanelPlaces {
	readonly #kept = new Map<Id, Kept>();

	/** Note where the reader is in each panel drawn in `frame`. */
	note(frame: HTMLElement): void {
		for (const panel of frame.querySelectorAll<HTMLElement>(PANEL)) {
			const focused = panel.ownerDocument.activeElement;
			this.#kept.set(panel.dataset['dockPanel'] ?? '', {
				panel,
				scrolled: [panel, ...panel.querySelectorAll('*')]
					.filter((el) => el.scrollTop !== 0 || el.scrollLeft !== 0)
					.map((el) => ({ ...found(panel, el), top: el.scrollTop, left: el.scrollLeft })),
				focus:
					focused !== null && panel.contains(focused)
						? { ...found(panel, focused), seen: focused.matches(':focus-visible') }
						: null,
			});
		}
	}

	/** Once a change is drawn, put the reader back in every panel mounted again. The place in one a maximized panel stands
	 *  over is kept until it is drawn; that in one of the `closed` is let go of, since it opens on something else. */
	giveBack(frame: HTMLElement, closed: readonly Id[]): void {
		for (const [id, { panel, scrolled, focus }] of this.#kept) {
			const drawn = frame.querySelector<HTMLElement>(`[data-dock-panel="${id}"]`);
			if (drawn === null && !closed.includes(id)) continue;
			this.#kept.delete(id);
			if (drawn === null || drawn === panel) continue;
			for (const at of scrolled) find(drawn, at)?.scrollTo({ top: at.top, left: at.left });
			const focused = focus === null ? undefined : find(drawn, focus);
			if (focus !== null && focused instanceof HTMLElement) {
				focused.focus({ preventScroll: true, focusVisible: focus.seen });
				// The panel is narrower or wider than it was, so its lines may have wrapped anew.
				focused.scrollIntoView({ block: 'nearest' });
			}
		}
	}
}
