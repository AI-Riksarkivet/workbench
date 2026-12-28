import { error } from '@sveltejs/kit';
import { invalidate } from '$app/navigation';
import type { Me } from '#lib/api/me.api.ts';
import { installExplorerTransport } from '#lib/api/explorer.ts';
import { setUserStateOwner } from '#lib/explore/browser-user-state.ts';
import { auth, initAuth, login } from '#lib/auth.svelte.ts';
import { whoIs } from '#lib/shell/who.ts';
import { railKey } from '#lib/shell/sidebar-memory.ts';
import type { LayoutLoad } from './$types';

// A single-page app: every route renders in the browser, from the static `index.html` fallback.
export const ssr = false;
export const prerender = false;

/** What the layout is read again by, once an answer of `GET /me` that came late is here. */
const ME = 'workbench:me';

/**
 * The layout contract every page reads: whether this stack signs people in, and who the reader is to
 * the workbench (the annotator's `GET /me`, the navbar's one source of identity).
 *
 * SIGN-IN FIRST. On a stack that signs people in, a signed-out visit to any page goes to the issuer and
 * comes back to the page it asked for; the `/auth/*` pages are the round trip itself. A `/config.json`
 * the app cannot use is a 503 that says why, and no service is called.
 *
 * `me` is null when the annotator could not answer, and `meFailure` says why: the navbar then says the
 * identity is unavailable rather than inventing one. The pages wait for that answer a moment and no longer
 * (`#lib/shell/who.ts`): most of them need the viewer alone.
 */
export const load: LayoutLoad = async ({ depends, fetch, url, untrack }) => {
	depends(ME);
	await initAuth(fetch);
	if (auth.configError) error(503, `Sign-in is not configured: ${auth.configError}`);
	installExplorerTransport();
	// Whose saved searches this tab keeps: the signed-in person; with sign-in off, the one local person.
	setUserStateOwner(auth.enabled ? (auth.session?.sub ?? null) : 'local');
	const path = untrack(() => url.pathname + url.search);
	if (path.startsWith('/auth/'))
		return { authEnabled: auth.enabled, me: null, meFailure: null, railKey: null };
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
	const [me, rail] = await Promise.all([
		whoIs(() => invalidate(ME)),
		railKey(auth.enabled ? (auth.session?.sub ?? null) : null),
	]);
	return {
		railKey: rail,
		authEnabled: auth.enabled,
		me: me.ok ? me.data : (null satisfies Me | null),
		meFailure: me.ok ? null : me,
	};
};
