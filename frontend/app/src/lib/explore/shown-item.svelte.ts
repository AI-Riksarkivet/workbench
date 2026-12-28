/**
 * The item the inspector is about: the hit selected (`explore.active`), or, where the Player turns a still-image
 * document's pages, the page it shows. A document's pages are rows of its row table (`/api/doc-chunks` reads them
 * there), so a page turned there is the row Row reads and the item Similar asks of. Called while a component is set
 * up; what it answers is reactive.
 */
import type { Hit } from '@workbench/explorer-api';
import { viewForHit, type DatasetView } from '@workbench/explorer-api/descriptor';
import { documentChunks } from '#lib/api/explore.api.ts';
import { openedKey, pageShown, partShown } from './doc-parts.ts';

export interface ShownItem {
	/** The page's own keys over the hit selected, or the hit; null while nothing is selected. */
	readonly hit: Hit | null;
	readonly view: DatasetView | null;
	/** Which of the document's `pages` it is, or -1 where it is the hit itself. */
	readonly page: number;
	readonly pages: number;
}

export function shownItem(selected: () => Hit | null): ShownItem {
	const hit = $derived(selected());
	const view = $derived(hit ? viewForHit(hit) : null);
	const partsRead = $derived(
		hit && view?.mediaKind === 'image' && view.defaultSearchTable !== null
			? documentChunks({ dataset: view.id, docId: view.docId(hit) })
			: null,
	);
	const parts = $derived<Hit[]>(partsRead?.current?.rows.objects() ?? []);
	const page = $derived(hit && view ? pageShown(view, parts, hit, openedKey(view, hit)) : -1);
	const shown = $derived<Hit | null>(hit && view ? partShown(view, parts, hit, page) : hit);
	return {
		get hit() {
			return shown;
		},
		get view() {
			return view;
		},
		get page() {
			return page;
		},
		get pages() {
			return parts.length;
		},
	};
}
