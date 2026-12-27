/**
 * What the document itself names, watched from `<head>` (`browser-check.ts`): its stylesheets and the script that starts the
 * app, for which no code of the app is there yet to ask again. Each is put into the document again after the waits a read is
 * sent again after, and where that does not help the page of `app.html` that says so is shown. It never loads the document
 * again by itself: a sign-in may be on its way back in its address.
 */
import { didNotCome } from './again.ts';
import { GATEWAY_WAITS_MS } from './api/gateway-waits.ts';

export function watchLoad(): void {
	const page = document.documentElement;
	// `app.html` shows its page by the clock only where this script did not come either.
	page.dataset.watched = '';
	// That page's link alone would drop the address's fragment, and one naming it would load nothing.
	addEventListener('click', (event) => {
		if (!(event.target instanceof Element) || !event.target.closest('#unloaded a')) return;
		event.preventDefault();
		location.reload();
	});

	const later = (tried: number, put: () => void): void => {
		const wait = GATEWAY_WAITS_MS[tried];
		if (wait === undefined) page.dataset.unloaded = '';
		else setTimeout(put, wait);
	};

	addEventListener(
		'error',
		({ target }) => {
			// The document's own stylesheets; one with `crossorigin` is Vite's, which its import asks for again (`again.ts`).
			if (!(target instanceof HTMLLinkElement) || target.rel !== 'stylesheet') return;
			if (target.crossOrigin !== null) return;
			const tried = Number(target.dataset.missing ?? 0);
			target.dataset.missing = String(tried + 1);
			later(tried, () => {
				const next = target.cloneNode() as HTMLLinkElement;
				next.addEventListener('load', () => next.removeAttribute('data-missing'));
				target.replaceWith(next);
			});
		},
		true,
	);

	let started = 0;
	addEventListener('unhandledrejection', ({ reason }) => {
		// Alone in its element, the start script has drawn nothing yet.
		const start = document.querySelector('#app > script:only-child');
		if (start === null) return;
		// An import of the app's own was asked for again already.
		if (reason instanceof Error && reason.name === 'NotLoaded') page.dataset.unloaded = '';
		else if (didNotCome(reason))
			later(started++, () => {
				// The same text, so the policy's hash admits it.
				const next = document.createElement('script');
				next.textContent = start.textContent;
				start.replaceWith(next);
			});
	});
}
