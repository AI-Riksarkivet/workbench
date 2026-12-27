/**
 * The app's own files, asked for again when one did not come: the network changed, a proxy failed for a moment, a pod was
 * being replaced. Every `import()` of the built app goes through {@link again} (`vite.config.ts` puts it into the helper
 * Vite calls for each, so a page of the app, a panel's editor and SvelteKit's own client are all asked for this way), and
 * `browser-check.js` asks again for what the document itself names (`load-watch.ts`).
 *
 * The same address is asked for again: Chromium 160 keeps no failed module (measured for a dropped connection, a 404 and an
 * answer of HTML, in the file imported and in one it imports), so what comes the second time is the one module. Chromium
 * 154 keeps it: there the waits pass, what did not come is said, and Try again loads the page.
 */
import { GATEWAY_WAITS_MS } from './api/gateway-waits.ts';

/** A file of the app that did not come, however often it was asked for. */
export class NotLoaded extends Error {
	override readonly name = 'NotLoaded';
}

/** Whether `error` is a file that did not come, and not a module that came and threw: Chromium's words for a module, or
 *  the preload helper's of Vite for a stylesheet. */
export function didNotCome(error: unknown): boolean {
	return (
		error instanceof Error &&
		/^(Failed to fetch dynamically imported module|Unable to preload CSS)/.test(error.message)
	);
}

let released: () => Promise<boolean> = async () => false;

/** Name what tells whether another release is served by now, whose files have other names: waiting on for a file of this
 *  one is then no use. Set as the app starts, since this module is loaded before SvelteKit's own can be. */
export function askReleased(ask: () => Promise<boolean>): void {
	released = ask;
}

/** What `load` answers, asked for again after each of the waits a read is sent again after; `NotLoaded` past them. */
export async function again<T>(load: () => Promise<T>): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await load();
		} catch (error) {
			if (!didNotCome(error)) throw error;
			const wait = GATEWAY_WAITS_MS[attempt];
			// Asked before the last wait only: while a release is rolled out, pods of both answer in turn, for the file and
			// for the version alike, and one of this release may have the file on the next ask.
			const last = attempt === GATEWAY_WAITS_MS.length - 1;
			if (wait === undefined || (last && (await released())))
				throw new NotLoaded('a file of the app did not come', { cause: error });
			await new Promise((done) => setTimeout(done, wait));
		}
	}
}
