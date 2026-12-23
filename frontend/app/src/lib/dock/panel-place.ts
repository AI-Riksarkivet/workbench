/**
 * Where the reader is in each of the dock's panels, kept over a change of the arrangement they did not ask to move them
 * in: the library mounts a panel again when the split around it comes or goes (a lone panel beside which the inspector
 * opens or closes), and a panel mounted afresh is scrolled to its top and has lost the focus. What a panel draws is its
 * module's, so it draws the same elements again, and each is found by its place among them.
 */

interface Kept {
	id: string;
	panel: HTMLElement;
	scrolled: { path: number[]; top: number; left: number }[];
	focus: { path: number[]; seen: boolean } | null;
}

const PANEL = '[data-dock-panel]';

/** `el`'s place under `root`: the index of each ancestor among its siblings, from the top. */
function pathOf(root: Element, el: Element): number[] {
	const path: number[] = [];
	for (let at: Element = el; at !== root && at.parentElement !== null; at = at.parentElement)
		path.unshift([...at.parentElement.children].indexOf(at));
	return path;
}

const at = (root: Element, path: readonly number[]): Element | undefined =>
	path.reduce<Element | undefined>((el, i) => el?.children[i], root);

/** Note where the reader is in each panel drawn in `frame`; the answer, called once the change is drawn, puts them back
 *  in every panel that was mounted again, and leaves the rest alone. */
export function keepPlaces(frame: HTMLElement): () => void {
	const kept = [...frame.querySelectorAll<HTMLElement>(PANEL)].map((panel): Kept => {
		const focused = panel.ownerDocument.activeElement;
		return {
			id: panel.dataset['dockPanel'] ?? '',
			panel,
			scrolled: [panel, ...panel.querySelectorAll('*')]
				.filter((el) => el.scrollTop !== 0 || el.scrollLeft !== 0)
				.map((el) => ({ path: pathOf(panel, el), top: el.scrollTop, left: el.scrollLeft })),
			focus:
				focused !== null && panel.contains(focused)
					? { path: pathOf(panel, focused), seen: focused.matches(':focus-visible') }
					: null,
		};
	});
	return () => {
		for (const { id, panel, scrolled, focus } of kept) {
			if (panel.isConnected) continue;
			const again = frame.querySelector<HTMLElement>(`[data-dock-panel="${id}"]`);
			if (again === null) continue;
			for (const { path, top, left } of scrolled) at(again, path)?.scrollTo({ top, left });
			const focused = focus === null ? undefined : at(again, focus.path);
			if (focus !== null && focused instanceof HTMLElement) {
				focused.focus({ preventScroll: true, focusVisible: focus.seen });
				// The panel is narrower or wider than it was, so its lines may have wrapped anew.
				focused.scrollIntoView({ block: 'nearest' });
			}
		}
	};
}
