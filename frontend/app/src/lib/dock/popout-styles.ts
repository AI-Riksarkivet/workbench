/**
 * A popped-out panel is laid out once its window is styled.
 *
 * horizon-layout opens a popout's window empty, copies the page's stylesheets into it (`mirrorPage`) and mounts the
 * panel at once, while the window loads those copies on its own. Laid out before they apply, a panel measures its
 * unstyled boxes (the browser's default margins, a box as tall as its content), and what it fits to them, a map's
 * camera or a canvas's size, is made for a box that is not the one it shows in. The library offers no moment the
 * copies have loaded, so the panel's own element waits for them: hidden (the `hidden` attribute, which the browser's
 * own stylesheet honours) until each stylesheet its window had still to load when the first panel was mounted in it
 * has loaded or failed, then shown, unstyled where one failed; or, at the latest, `STYLES_WAIT_MS` after it was mounted,
 * shown however far they got. In the page itself nothing is hidden: its stylesheets were loaded with it, and one that
 * failed there would never say so again.
 */
import type { Attachment } from 'svelte/attachments';

/**
 * How long a popped-out panel waits for its window's stylesheets before it is shown as they are. A request the browser
 * never settles (a stalled connection, a proxy that holds it) fires neither `load` nor `error`, and must not cost the
 * person the panel: past this, it is shown unstyled, as it is when a stylesheet fails. The copies come from the page's
 * own origin, most from its cache, so they settle in a fraction of this when they settle at all.
 */
const STYLES_WAIT_MS = 4000;

/** Per popout window, settled once the stylesheets it was loading when its first panel was mounted have settled. */
const styled = new WeakMap<Document, Promise<void>>();

function styledOf(doc: Document): Promise<void> {
	let settled = styled.get(doc);
	if (settled === undefined) {
		const loading = [...doc.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"]')].filter(
			(link) => link.sheet === null && !link.disabled,
		);
		const view = doc.defaultView;
		const loaded = Promise.all(
			loading.map(
				(link) =>
					new Promise<void>((done) => {
						link.addEventListener('load', () => done(), { once: true });
						link.addEventListener('error', () => done(), { once: true });
					}),
			),
		).then(() => undefined);
		// The window's own timer: the page's would run on the page's clock, which a hidden or throttled page slows.
		settled =
			view === null
				? loaded
				: Promise.race([
						loaded,
						new Promise<void>((done) => view.setTimeout(done, STYLES_WAIT_MS)),
					]);
		styled.set(doc, settled);
	}
	return settled;
}

/** Hide a popped-out panel's element until its window's stylesheets have loaded or failed, `STYLES_WAIT_MS` at most. */
export const hiddenUntilStyled: Attachment<HTMLElement> = (node) => {
	const doc = node.ownerDocument;
	if (doc === document) return;
	let live = true;
	node.hidden = true;
	void styledOf(doc).then(() => {
		if (live) node.hidden = false;
	});
	return () => {
		live = false;
	};
};
