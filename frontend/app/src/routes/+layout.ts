import { error } from '@sveltejs/kit';
import { installExplorerTransport } from '#lib/api/explorer.ts';
import { setUserStateOwner } from '#lib/explore/browser-user-state.ts';
import { auth, initAuth, login } from '#lib/auth.svelte.ts';
import { who } from '#lib/shell/who.svelte.ts';
import { railKey } from '#lib/shell/sidebar-memory.ts';
import type { LayoutLoad } from './$types';

// A single-page app: every route renders in the browser, from the static `index.html` fallback.
export const ssr = false;
export const prerender = false;

/**
 * The layout contract every page reads: whether this stack signs people in, and the key the person's sidebar choices are
 * kept under.
 *
 * SIGN-IN FIRST. On a stack that signs people in, a signed-out visit to any page goes to the issuer and
 * comes back to the page it asked for; the `/auth/*` pages are the round trip itself. A `/config.json`
 * the app cannot use is a 503 that says why, and no service is called.
 *
 * Who the reader is stands apart (`who`): the load waits for it a moment, and the pages read it as state.
 */
export const load: LayoutLoad = async ({ fetch, url, untrack }) => {
	await initAuth(fetch);
	if (auth.configError) error(503, `Sign-in is not configured: ${auth.configError}`);
	installExplorerTransport();
	// Whose saved searches this tab keeps: the signed-in person; with sign-in off, the one local person.
	setUserStateOwner(auth.enabled ? (auth.session?.sub ?? null) : 'local');
	const path = untrack(() => url.pathname + url.search);
	if (path.startsWith('/auth/'))
		return {
			authEnabled: auth.enabled,
			railKey: null,
		};
	if (auth.enabled && !auth.session) {
		// A load never sees the fragment; the address the browser opened does, and the sign-in round trip
		// returns to all of it.
		await login(`${path}${location.hash}`);
		// A provider that will not sign anyone in to this app's client is said here, not on its own error page.
		if (auth.configError) error(503, `Sign-in is not configured: ${auth.configError}`);
		// The browser is leaving for the issuer; render nothing meanwhile.
		await new Promise<never>(() => {});
	}
	// The key the person's sidebar choices are kept under, made here so the shell reads them as it first renders.
	const [, rail] = await Promise.all([
		who.ask(),
		railKey(auth.enabled ? (auth.session?.sub ?? null) : null),
	]);
	return {
		railKey: rail,
		authEnabled: auth.enabled,
	};
};
