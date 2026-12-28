<script lang="ts">
	import '../app.css';
	import { invalidate, onNavigate } from '$app/navigation';
	import { navigating, page } from '$app/state';
	import { appearance } from '@ui-kit/core/appearance';
	import { APPEARANCE } from '#lib/appearance-options.ts';
	import { untrack, type Snippet } from 'svelte';
	import { AppShell, type NavUser } from '#lib/shell/index.ts';
	import { Toaster } from '@ui-kit/core/toast';
	import { palette } from '#lib/shell/popouts.svelte.ts';
	import CommandPalette from '#lib/shell/command-palette.svelte';
	import ShortcutSheet from '#lib/shell/shortcut-sheet.svelte';
	import Opening from '#lib/shell/Opening.svelte';
	import SessionPrompt from '#lib/shell/session-prompt.svelte';
	import StoreReadout from '#lib/shell/StoreReadout.svelte';
	import { perfEnabled } from '@workbench/gpu/perf';
	import { auth, RENEW_MARGIN_SECONDS, renewSession } from '#lib/auth.svelte.ts';
	import { sessionEnded } from '#lib/reauth.svelte.ts';
	import { appSidebar, PAGE_NAMES, railKind, type ProjectRows } from '#lib/nav.ts';
	import { dockRail } from '#lib/dock/dock-rail.svelte.ts';
	import { datasetName } from '#lib/dataset-label.ts';
	import {
		forgetVisit,
		readRecents,
		rememberVisit,
		visited,
		type Recent,
		type RecentKind,
	} from '#lib/shell/recents.ts';
	import { fetchProject } from '#lib/api/projects.api.ts';
	import { linkWith, projectOf } from '#lib/project.ts';
	import { late, ME } from '#lib/shell/who.svelte.ts';
	import type { LayoutData } from './$types';

	let { children, data }: { children: Snippet; data: LayoutData } = $props();

	// Every in-app link carries the reader's project (`?project=`), so it survives navigation; on a project's own page
	// the project is the one its path names.
	const link = $derived(linkWith(page.params.project ?? projectOf(page.url)));
	// The sidebar follows where the reader is: the address as the page last wrote it (a dataset's dock writes its view
	// into the address without a navigation, `page.shallow`), the dataset its dock told it about, and the project its
	// path names, on its own page and on a task's canvas. The project is the same read instance the project's pages hold,
	// so where a page reads it too no second request goes out; its answer counts for the session as any read of the
	// annotator does (`#lib/reauth.svelte.ts`).
	const address = $derived(
		page.shallow?.url && page.shallow.url.pathname === page.url.pathname
			? page.shallow.url
			: page.url,
	);
	const projectId = $derived(page.params.project ?? null);
	const projectRead = $derived(projectId === null ? null : fetchProject({ projectId }));
	const projectRows = $derived.by((): ProjectRows | null => {
		const answer = projectRead?.current;
		if (projectId === null || !answer?.ok) return null;
		const { project, permissions } = answer.data;
		return { project: projectId, name: project.title || project.slug, permissions };
	});
	// The datasets and projects opened lately in this browser, which the sidebar's switcher offers: one is remembered
	// once its page has opened it (the dataset's dock mounted, the project's read answered), and a project whose read
	// is refused (403) or finds nothing (404) is forgotten. A dataset no longer readable stays until the person opens
	// it again: its page says why, as any address's does. Each write merges into what storage holds then, so two tabs
	// keep each other's visits; where no key can be made the lists last the page.
	let recentDatasets = $derived(data.railKey === null ? [] : readRecents(data.railKey, 'datasets'));
	let recentProjects = $derived(data.railKey === null ? [] : readRecents(data.railKey, 'projects'));
	function keep(kind: RecentKind, next: Recent[]): void {
		if (kind === 'datasets') recentDatasets = next;
		else recentProjects = next;
	}
	function remember(kind: RecentKind, entry: Recent): void {
		const key = data.railKey;
		const held = untrack(() => (kind === 'datasets' ? recentDatasets : recentProjects));
		keep(kind, key === null ? visited(held, entry) : rememberVisit(key, kind, entry));
	}
	function forget(kind: RecentKind, id: string): void {
		const key = data.railKey;
		const held = untrack(() => (kind === 'datasets' ? recentDatasets : recentProjects));
		keep(kind, key === null ? held.filter((r) => r.id !== id) : forgetVisit(key, kind, id));
	}
	$effect(() => {
		const opened = dockRail.current?.dataset;
		if (opened !== undefined) remember('datasets', { id: opened, name: datasetName(opened) });
	});
	$effect(() => {
		if (projectRows !== null)
			remember('projects', { id: projectRows.project, name: projectRows.name });
	});
	$effect(() => {
		const answer = projectRead?.current;
		if (
			projectId !== null &&
			answer &&
			!answer.ok &&
			(answer.status === 403 || answer.status === 404)
		)
			forget('projects', projectId);
	});
	const pageNav = $derived(
		appSidebar(
			link,
			{
				pathname: address.pathname,
				search: address.searchParams,
				dataset: page.params.id ?? null,
				project: projectId,
			},
			{
				dataset: dockRail.current,
				project: projectRows,
				recents: { datasets: recentDatasets, projects: recentProjects },
			},
		),
	);

	/** What the page being opened is called, while it is. */
	const opening = $derived.by((): string | null => {
		if (!navigating.to) return null;
		const { id, project } = navigating.to.params ?? {};
		if (id) return datasetName(id);
		return project ? 'the project' : 'the page';
	});

	/** Up-to-two-letter initials for the avatar. */
	function initialsOf(name: string): string {
		const words = name.trim().split(/\s+/).filter(Boolean);
		const first = words[0] ?? name;
		const second = words[1];
		return (second ? `${first[0] ?? ''}${second[0] ?? ''}` : first.slice(0, 2)).toUpperCase();
	}

	// The identity comes from the workbench's own `GET /me`. When it could not be read, the reader is
	// still signed in: the navbar says the identity is unavailable, and sign-out stays reachable.
	const user = $derived.by((): NavUser | null => {
		const me = data.me;
		if (me) {
			const name = me.name ?? me.email ?? me.sub;
			return { name, initials: initialsOf(name), ...(me.email ? { email: me.email } : {}) };
		}
		if (data.meAwaited && auth.session)
			return { name: 'Not known yet', email: 'Waiting for the annotator', initials: '…' };
		if (data.meFailure !== null && auth.session) {
			return { name: 'Identity unavailable', email: data.meFailure.detail, initials: '!' };
		}
		return null;
	});

	// Who the reader is came after the page stopped waiting: the page reads it once no navigation is under way, since one
	// that is would put the page back as it was read before.
	$effect(() => {
		if (!data.meAwaited) late.answer = null;
		else if (late.answer !== null && navigating.to === null) void invalidate(ME);
	});

	// The session ends when its token does: it is renewed in place where the provider gave a refresh token, and
	// otherwise the person is asked to sign in again (the shell's one prompt), never sent away with their work on screen.
	async function renewOrAsk(): Promise<void> {
		if (!(await renewSession())) sessionEnded();
	}
	$effect(() => {
		const session = auth.session;
		// Tokens dropped (a sign-out here or in another tab): nothing left to renew, and the timer stops.
		if (!session || session.expiresAt === 0 || !auth.tokensHeld) return;
		const wait = Math.max((session.expiresAt - RENEW_MARGIN_SECONDS) * 1000 - Date.now(), 0);
		const timer = setTimeout(() => void renewOrAsk(), wait);
		return () => clearTimeout(timer);
	});
	// A tab the browser held in the background may come back past its expiry before the timer runs (timers there are
	// clamped): it asks at once, on its return.
	function returned(): void {
		const session = auth.session;
		if (
			document.visibilityState !== 'visible' ||
			!session ||
			session.expiresAt === 0 ||
			!auth.tokensHeld
		)
			return;
		if (session.expiresAt - RENEW_MARGIN_SECONDS <= Date.now() / 1000) void renewOrAsk();
	}

	// The person's theme, light or dark, and accent: kept in this browser and already on the page before it painted
	// (`/appearance-boot.js`, which the design system's Vite plugin builds with the same options); from here the store
	// owns it, and follows the system when the mode is `system`.
	$effect(() => appearance.start(APPEARANCE));

	// The page that leaves fades out over the new one, which takes no part in the transition: a page that does gets no
	// press until it ends (measured in Chromium 154: presses went to `<html>` for about 300 ms after each change of page).
	onNavigate((navigation) => {
		if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches)
			return;
		// A change of the address alone (a page writing its view into it, `#lib/dock/link.ts`) stays on the
		// page it is on: it gets no page transition.
		if (navigation.from?.url.pathname === navigation.to?.url.pathname) return;
		const { style } = document.documentElement;
		style.viewTransitionName = 'root';
		return new Promise((done) => {
			const transition = document.startViewTransition(async () => {
				done();
				await navigation.complete;
				style.viewTransitionName = 'none';
			});
			// One that another overtook is skipped, and one whose navigation was aborted fails its update: both are a
			// navigation's ordinary outcomes, so the promises such a transition rejects are not left uncaught.
			for (const outcome of [transition.updateCallbackDone, transition.ready, transition.finished])
				outcome.catch(() => {});
		});
	});
</script>

<svelte:document onvisibilitychange={returned} />

<!-- The sign-in round trip is no page of the app: it shows no sidebar or breadcrumb, only its own line. -->
{#if page.route.id?.startsWith('/auth/')}
	{@render children()}
{:else}
	<AppShell
		pathname={page.url.pathname}
		routeId={page.route.id}
		{user}
		authEnabled={data.authEnabled}
		railKey={data.railKey}
		rail={railKind(page.route.id)}
		{pageNav}
		pages={PAGE_NAMES}
		{link}
		onpalette={() => palette.show()}
	>
		<SessionPrompt />
		{#if opening !== null}<Opening what={opening} />{/if}
		{@render children()}
		<CommandPalette
			{link}
			{pageNav}
			orgs={(data.me?.orgs ?? []).map((o) => o.org)}
			recents={{ datasets: recentDatasets, projects: recentProjects }}
		/>
		<ShortcutSheet />
		<!-- What an act did, said once and gone: above the status bar's line. -->
		<Toaster offset={{ bottom: '2.75rem', right: '1.5rem' }} />
		{#if perfEnabled()}
			<StoreReadout />
		{/if}
	</AppShell>
{/if}
