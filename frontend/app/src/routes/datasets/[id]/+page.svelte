<script lang="ts">
	/**
	 * One dataset: a dock of the workbench's panels over it (`PANELS`), which the sidebar lists under what they are of
	 * (`dockRail`); its saved views are the picker the header shows beside its name (`ViewPicker`, through
	 * `headerPart`), which says what an act on a view did; what kept one from happening, and what a view or a link
	 * could not bring back, is said in the page's notice lines. The arrangement is the dataset's: restored once,
	 * autosaved after every change, and can be saved as a named view with a plain table's set-ups and the rows it
	 * listed; where both are kept is `#lib/dock/store.ts`'s decision alone (this browser, per person). A dataset opened with no
	 * link that says otherwise opens with its default view, else its last arrangement, else the default
	 * that fits it (`defaultLayout`): its main panel and the views it can feed (`panelGates`). What is selected opens the
	 * inspector, and so does a link that names a row; while nothing is selected it is put away, where it stood kept for the
	 * next selection (`putAway`), unless the reader opens it.
	 *
	 * THE ADDRESS IS THE VIEW (`#lib/dock/link.ts`): the search, the filters, the row opened, the graph's
	 * entity, a plain table's set-ups and the node its rows list, the panels shown and the one
	 * maximized are written into it as they change (replacing the
	 * history entry, so Back leaves the dataset), and a link or a reload opens on them: the panels it names
	 * are brought in front over the restored layout.
	 *
	 * A SHARED VIEW'S LINK (`?view=<id>`, ADR 0022) opens the view the annotator keeps under that id, read under the
	 * reader's own rights, and applies it over the dataset's default view: the same arrangement, table, set-ups and
	 * search the sharer saved, checked part by part as a view kept in this browser is. Once applied the parameter
	 * leaves the address, which then carries what is shown as any address here does, and the header's picker names it.
	 * A refusal is said with the door's reason and nothing is applied.
	 *
	 * WHAT A VIEW NAMES THAT IS GONE (a table the dataset no longer holds, a column its table no longer has) is left out
	 * and named in the dock's one status line (`#lib/dock/view-fit.ts`), for a view kept here and a shared one alike.
	 *
	 * OPENED FROM A TASK (`?project=&task=&pass=`, `#lib/item-link.ts`): the page offers the way back to that task's
	 * labeling page on its pass, built from the two ids held to an id's shape and a pass the canvas walks, never from a
	 * URL the address carries, while the row the link opened is the one open. Another row opened drops it from the page
	 * and the address; a saved or shared view never carries it (a view keeps a `DockLink`, a shared one names itself).
	 *
	 * The page also hosts what every panel shares and none owns: the health poll the search modes read,
	 * and the keyboard's `/` and Escape.
	 */
	import { FileText, Search } from '@lucide/svelte';
	import { pageActions } from '#lib/shell/page-actions.svelte.ts';
	import { DATASET_KEYS } from '#lib/explore/dataset-keys.ts';
	import { pressed } from '@workbench/keys';
	import { shortcuts } from '#lib/shell/shortcuts.svelte.ts';
	import { onDestroy, onMount, tick, untrack, type ComponentProps } from 'svelte';
	import type { LayoutConfig } from '@ui-kit/core/dock';
	import { maximizePanel, shownPanels } from '@ui-kit/core/dock/layout';
	import { navigating, page } from '$app/state';
	import { afterNavigate, goto } from '$app/navigation';
	import { Button } from '@ui-kit/core/button';
	import { auth } from '#lib/auth.svelte.ts';
	import Dock from '#lib/dock/Dock.svelte';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import ViewPicker from '#lib/dock/ViewPicker.svelte';
	import { headerPart } from '#lib/shell/header-part.svelte.ts';
	import { dockRail } from '#lib/dock/dock-rail.svelte.ts';
	import {
		bring,
		defaultLayout,
		docked,
		inspect,
		inspecting,
		isInspector,
		isPanelId,
		isPlace,
		panelGroups,
		putAway,
		rearranged,
		storedOf,
		type Arranged,
		type DatasetKind,
		type PanelId,
	} from '#lib/dock/layout.ts';
	import { PANEL_ICONS } from '#lib/dock/panel-icons.ts';
	import { followLink } from '#lib/dock/follow-link.ts';
	import { followDatasetLink } from '#lib/dock/open-dataset.ts';
	import { reading } from '#lib/api/reading.ts';
	import { readDockLink, unusedOf, writeDockLink, type DockLink } from '#lib/dock/link.ts';
	import { startWorkbench, type WorkbenchSession } from '#lib/dock/session.ts';
	import { openWorkbenchStore, type ViewSnapshot } from '#lib/dock/store.ts';
	import { fitItems, fitView } from '#lib/dock/view-fit.ts';
	import { readSharedView, type DockViews, type ViewRead } from '#lib/dock/views.svelte.ts';
	import type { ApiResult } from '#lib/api/client.ts';
	import { openSharedView, type SharedView } from '#lib/api/views.api.ts';
	import { sharedViewsOf } from '#lib/dock/shared-views.ts';
	import { plain } from '#lib/plain/plain.svelte.ts';
	import { explore } from '#lib/explore/explore.svelte.ts';
	import { labels } from '#lib/explore/labels.svelte.ts';
	import { graphGate, itemsHaveMedia, panelGates } from '#lib/explore/pane-capabilities.ts';
	import { serviceHealth } from '#lib/explore/service-health.svelte.ts';
	import { graphExplorer } from '#lib/graph/graph-explorer.svelte.ts';
	import { leftOutWords } from '#lib/explore/filters/filters.ts';
	import { itemColumns, itemsTable } from '#lib/explore/filters/item-columns.ts';
	import { showItems } from '#lib/query/on-map.ts';
	import { activeTable } from '@workbench/explorer-api/descriptor';
	import { crossFilter } from '#lib/atlas/cross-filter.svelte.ts';
	import { thumbSource } from '#lib/atlas/pictures.ts';
	import { titleOf } from '#lib/nav.ts';
	import { datasetName } from '#lib/dataset-label.ts';
	import { describing } from '#lib/describe/describe.svelte.ts';
	import { descriptorStanding } from '#lib/api/descriptors.api.ts';
	import { failureText } from '#lib/failure.ts';
	import { consoles } from '#lib/query/query.svelte.ts';
	import { checking } from '#lib/schema/check.svelte.ts';
	import LeaveDescribing from '#lib/describe/LeaveDescribing.svelte';
	import { ORIGIN_PARAMS, taskHref, taskOrigin } from '#lib/item-link.ts';

	let { data } = $props();
	/** The task this dataset was opened from (`#lib/item-link.ts`) and the row its link opened, read once as the page
	 *  opens. The way back is offered while that row is the one open; once another row opens it is gone, from the page
	 *  and from its address, so a link copied later does not offer someone else the way back to a task. */
	const openedFrom = untrack(() => {
		const origin = taskOrigin(page.url.searchParams);
		return origin === null ? null : { origin, row: readDockLink(page.url.searchParams).row };
	});
	let fromTask = $state(openedFrom?.origin ?? null);
	// The layout mounts this page afresh for each dataset: the id, the dataset's shape and its gates are
	// read once.
	// svelte-ignore state_referenced_locally
	const id = data.id;
	/** A dataset with no workbench descriptor: the dock holds its plain table (`#lib/plain`). */
	// svelte-ignore state_referenced_locally
	const isPlain = data.facts !== null && !data.facts.stamped;
	// svelte-ignore state_referenced_locally
	const view = data.view;
	/** Whether this dataset's map can draw its points as pictures: a stamped dataset that declares them. */
	const canShowPictures = !isPlain && view !== null && thumbSource(view).role !== null;
	/** Whether it does, as its address and its saved views carry it. */
	const picturesShown = $derived(canShowPictures && crossFilter.picturesOn(id));
	const gates = $derived(
		panelGates(view, {
			rowTable: view?.searchTable(page.url.searchParams.get('table'))?.row_table ?? null,
			plain: isPlain,
			tables: data.facts === null ? null : Object.keys(data.facts.tables).length,
			columns: isPlain && plain.table ? (plain.facts?.tables[plain.table]?.columns ?? []) : [],
			...(plain.facts ? { limits: plain.facts.setup_limits } : {}),
		}),
	);
	/** What the dataset holds, which its default layout and its inspector are fitted to. */
	const kind: DatasetKind = isPlain
		? 'plain'
		: view?.isPlayable && view.hasTime
			? 'time'
			: view !== null && !itemsHaveMedia(view)
				? 'text'
				: 'image';
	const fit = $derived({ kind, gates, labelled: labels.shown(id).length > 0 });
	/**
	 * The link this page opened on, followed as the page mounts (`followDatasetLink`): the load only read it. Back or
	 * Forward to an entry whose address this page wrote (a shallow entry) loads the page at the address it first opened
	 * at (`page.url`, which the load read); the entry's own address is `page.shallow.url`, and that is the view to show:
	 * it is followed here, over the load's.
	 */
	const opened = untrack((): DockLink => {
		const entry = page.shallow?.url;
		if (entry && view && entry.search !== page.url.search)
			return followLink(view, entry.searchParams);
		followDatasetLink(data, data.link);
		return data.link;
	});
	/** What the link last followed carried that was not used, and why. */
	let linkProblem = $state<string | null>(unusedOf(opened));
	/** The link last followed. A link to this same dataset runs the load again without remounting the page: the new link
	 *  is followed as it lands, after the layout opened what its load read again (`DatasetScope`). */
	// svelte-ignore state_referenced_locally
	let followed = data.link;
	$effect.pre(() => {
		const link = data.link;
		if (link === followed) return;
		followed = link;
		linkProblem = unusedOf(link);
		untrack(() => followDatasetLink(data, link));
	});

	/** `base` with the panels a link named brought in front, the inspector open where it named a row or a document, and the
	 *  panel it maximized maximized where it stands. */
	function withLink(base: Arranged, link: DockLink = opened): Arranged {
		let next = base;
		for (const panel of link.panels) next = bring(next, panel, fit);
		if (!isPlain && (link.row !== null || link.doc !== null)) next = inspect(next, fit);
		if (link.max === null) return next;
		next = bring(next, link.max, fit);
		return { ...next, layout: maximizePanel(next.layout, link.max) };
	}

	/** The dock's arrangement, null until it is restored; what of it is stored and saved as a view is `storedOf`'s. */
	let arranged = $state.raw<Arranged | null>(null);

	/** Whether something is selected, or named by the link and still read: what the inspector shows. */
	const selected = $derived(
		isPlain ? plain.opened !== null : explore.active !== null || explore.linked !== null,
	);

	/** `config`, an arrangement of its own, as the dock opens it: with nothing selected, without the empty inspector. */
	function openedAs(config: LayoutConfig): Arranged {
		const at = docked(config);
		return selected ? at : putAway(at);
	}

	let session = $state.raw<WorkbenchSession | null>(null);
	/** Why the stored layout could not be read; while set, nothing is saved over it. */
	let unreadable = $state<string | null>(null);
	/** The layout as last restored or saved, so the restored value is not written back. */
	let last: string | null = null;
	/** The shared view this page's link names, read once as the page opens. */
	const sharedId = untrack(() => page.url.searchParams.get('view'));
	/** Whether that shared view was applied, after which its parameter leaves the address. */
	let sharedApplied = $state(false);
	/** What applying a view did that the person should know: a shared view opened, a refusal, or what is gone. */
	let viewNotice = $state<{ text: string; problem: boolean } | null>(null);

	/** What holds this page's filters, and says which of them was let go of. */
	const narrowed = isPlain ? plain : explore;
	/** Whether the map draws nothing but what is lit, while something is. */
	const onlyMatches = (): boolean =>
		isPlain
			? plain.map.only && (!!plain.rows.q || plain.rows.filters.length > 0)
			: crossFilter.map.only &&
				(!explore.browsing || explore.filters.length > 0) &&
				(explore.mapSelection?.of !== 'atlas' ||
					!!explore.spec.q ||
					!!explore.spec.image ||
					explore.filters.length > 0);

	/** What a view holds of what is on screen now. The header reads it for a moment after this page is gone
	 *  (`#lib/shell/shown.svelte.ts`), so none of it is a derived of the page's. */
	function snapshot(): ViewSnapshot | null {
		if (arranged === null) return null;
		return {
			layout: storedOf(arranged),
			table: isPlain ? plain.table : null,
			setups: isPlain ? $state.snapshot(plain.setups) : {},
			q: isPlain ? plain.rows.q : explore.named.q || null,
			node: isPlain ? plain.linked : null,
			entity: isPlain ? null : graphExplorer.selectedId,
			filters: $state.snapshot(isPlain ? plain.rows.filters : explore.named.filters),
			only: onlyMatches(),
			asked: isPlain ? null : (explore.mapSelection?.asked ?? explore.unasked?.asked ?? null),
			thumbs: canShowPictures && crossFilter.picturesOn(id),
			placement: crossFilter.picturePlacement,
			labels: isPlain ? [] : labels.shown(id),
		};
	}

	/** Whether the link this page opened on says what to show, over the dataset's default view. */
	const linked = (link: DockLink): boolean =>
		link.panels.length > 0 ||
		link.max !== null ||
		Object.keys(link.setups).length > 0 ||
		link.node !== null ||
		link.filters.length > 0 ||
		link.q !== null ||
		link.row !== null ||
		link.entity !== null ||
		link.labels.length > 0 ||
		(link.thumbs && canShowPictures);

	const store = $derived(session?.store ?? null);
	const autosave = $derived(session?.autosave ?? null);
	const views = $derived(session?.views ?? null);

	$effect(() =>
		shortcuts.offer(() => [{ heading: 'The dataset', items: Object.values(DATASET_KEYS) }]),
	);

	/** `/` focuses the search box; Escape closes the open item. Neither while typing in a field, nor for a key a layer
	 *  above the page took (a dialog's Escape closes the dialog alone: its escape layer marks the key taken). */
	function onKeydown(event: KeyboardEvent): void {
		if (event.defaultPrevented) return;
		const target = event.target as HTMLElement | null;
		const typing =
			!!target &&
			(target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
		if (typing) return;
		if (pressed(event, DATASET_KEYS.search)) {
			event.preventDefault();
			void focusDatasetSearch();
		} else if (pressed(event, DATASET_KEYS.close)) {
			if (isPlain ? plain.opened === null : explore.active === null) return;
			if (isPlain) plain.opened = null;
			else explore.active = null;
		}
	}

	/** The dataset's own search box (`data-dataset-search`), never another panel's: the Results (or Rows)
	 *  panel is brought in front first when it is closed or behind a tab. */
	async function focusDatasetSearch(): Promise<void> {
		const find = (): HTMLInputElement | null =>
			document.querySelector<HTMLInputElement>('input[data-dataset-search]');
		if (!find()) {
			dockControl.reveal('results');
			await tick();
		}
		const box = find();
		box?.focus();
		box?.select();
	}

	onMount(() => serviceHealth.subscribe());
	// A check nobody will read is not read out: it stops with the page.
	onDestroy(() => checking.stop());

	// The sidebar lists this dataset's panels (`#lib/nav.ts`), read from this page as it changes.
	onMount(() =>
		dockRail.attach({
			dataset: id,
			get groups() {
				return panelGroups(isPlain).map(({ title, panels }) => ({
					title,
					panels: panels.map((panel) => ({
						...panel,
						icon: PANEL_ICONS[panel.id],
						unavailable: gates[panel.id],
						place: isPlace(panel.id),
					})),
				}));
			},
			get shown() {
				return arranged === null ? [] : shownPanels(arranged.layout).filter(isPanelId);
			},
			reveal: (panel) => {
				if (isPanelId(panel)) dockControl.focus(panel);
			},
			panelQuery: (panel) => {
				if (arranged === null || !isPanelId(panel))
					return new URLSearchParams(location.search).toString();
				const query = addressOf(bring(arranged, panel, fit).layout, panel);
				query.delete('view');
				return query.toString();
			},
		}),
	);

	/** Who hands the shell its part: this instance (`#lib/shell/shown.svelte.ts`). */
	const owner = {};

	// The header names the view applied and offers the rest, beside the dataset's name, once the views are read.
	$effect(() => {
		if (views)
			return headerPart.show(owner, viewPicker, {
				views,
				dataset: id,
				onapply: applyView,
			});
	});

	onMount(() => {
		let left = false;
		const opening = openWorkbenchStore(auth.enabled ? (auth.session?.sub ?? null) : null);
		// Asked for beside the store, and applied once the dock is up.
		const sharedOpening = sharedId === null ? null : openSharedView(sharedId);
		void startWorkbench(
			opening,
			id,
			{
				snapshot,
				rearranged: (saved, now) => rearranged(saved, now, kind),
				shared: sharedViewsOf(id),
				onLayout: (read, wasRefused) => {
					unreadable = read.status === 'unreadable' ? read.detail : null;
					if (wasRefused && read.status === 'ok') {
						arranged = openedAs(read.layout);
						last = JSON.stringify(arranged.layout);
					}
				},
				started: (started) => {
					const read = started.restored;
					unreadable = read.status === 'unreadable' ? read.detail : null;
					const stored = read.status === 'ok' ? read.layout : firstLayout();
					arranged = withLink(openedAs(stored));
					session = started;
					if (sharedOpening === null) applyDefault();
					void sharedOpening?.then((result) => {
						if (!left) openShared(result);
					});
				},
			},
			() => left,
		);
		return () => {
			left = true;
			session?.stop();
		};
	});

	// Every change after the restore: the named view re-checks its modified marker, and the draft is
	// saved. The restored value itself is not written back.
	$effect(() => {
		if (arranged === null || autosave === null) return;
		const serialized = JSON.stringify(arranged.layout);
		if (last === null || serialized === last) {
			last = serialized;
			return;
		}
		last = serialized;
		views?.touch();
		autosave.schedule(storedOf(arranged));
	});

	/** Apply a saved view; one this app cannot show leaves what is on screen as it is, and says why. */
	function applyView(viewId: string): void {
		const read: ViewRead | undefined = session?.views.select(viewId);
		if (read === undefined) return;
		if (read.status === 'unreadable') {
			session?.views.report(`This view could not be applied: ${read.detail}.`);
			return;
		}
		if (read.status !== 'ok') return;
		const missing = applySnapshot(read.view);
		consoles.start(read.queries);
		viewNotice = missing.length > 0 ? { text: missing.join(' '), problem: true } : null;
		session?.views.activate(viewId);
	}

	/** Each table the plain dataset holds, by name, and its columns. */
	function heldTables(): Record<string, string[]> {
		return Object.fromEntries(
			Object.entries(plain.facts?.tables ?? {}).map(([name, table]) => [
				name,
				table.columns.map((c) => c.name),
			]),
		);
	}

	/** Apply what a view holds that the dataset still holds; answers what it names that is gone, as sentences. A query of
	 *  somebody else's (`theirs`: the view came by its link) waits for the reader to run it. */
	function applySnapshot(saved: ViewSnapshot, theirs = false): readonly string[] {
		const items = view === null ? null : itemsTable(view, activeTable());
		const {
			view: held,
			missing,
			leftOut,
		} = isPlain
			? fitView(saved, heldTables(), plain.facts?.unreadable ?? {})
			: fitItems(saved, view === null || items === null ? [] : itemColumns(view, items));
		let gone: string[] = [];
		if (isPlain) {
			// A table that is gone takes its set-ups, node and search with it: the table in view keeps its own.
			if (saved.table === null || held.table !== null) {
				if (held.table !== null && held.table !== plain.table) plain.choose(held.table);
				plain.restore(held.setups, held.node, held.filters);
				plain.map.only = held.only;
				if (held.q || (held.node === null && plain.rows.q)) plain.search(held.q ?? '');
			}
		} else {
			const noGraph = held.entity !== null && view !== null ? graphGate(view) : null;
			const entity = noGraph === null ? held.entity : null;
			if (noGraph !== null) gone = [`The graph’s node ${held.entity} is not selected: ${noGraph}.`];
			if (entity !== null) graphExplorer.open(id, entity);
			const { q, filters, asked } = held;
			const waits = theirs && asked !== null;
			if (asked !== null && !waits) {
				explore.narrowBy(filters);
				void showItems(id, asked);
			} else if (q === null && entity !== null) {
				explore.narrowBy(filters);
				graphExplorer.listEntity(entity);
			} else if (
				(q ?? '') !== explore.spec.q ||
				JSON.stringify(filters) !== JSON.stringify(explore.filters) ||
				explore.mapSelection !== null
			)
				explore.apply({
					...explore.spec,
					q: q ?? '',
					filters: filters.length > 0 ? filters : undefined,
				});
			explore.unasked = waits ? { asked, run: () => void showItems(id, asked) } : null;
			crossFilter.map.only = held.only;
		}
		if (view !== null) {
			crossFilter.setPictures(id, held.thumbs && canShowPictures);
			crossFilter.picturePlacement = held.placement;
			labels.show(id, held.labels);
		}
		narrowed.leftOut = leftOut;
		arranged = openedAs(held.layout);
		return [...missing, ...gone];
	}

	/** The dataset's default view, where it has one and the link names nothing else to show. */
	function applyDefault(): void {
		const preferred = session?.views.defaultId ?? null;
		// A page mounted again on newer versions keeps what the reader had: the layout it restores is theirs.
		if (preferred !== null && !linked(opened) && !reading.refreshed(id)) applyView(preferred);
	}

	/**
	 * Apply the shared view this page's link names, or say why it was not and open as the dataset opens with no shared
	 * view.
	 */
	function openShared(result: ApiResult<SharedView>): void {
		const refuse = (text: string): void => {
			applyDefault();
			viewNotice = { text, problem: true };
		};
		if (!result.ok) {
			refuse(`This shared view could not be opened: ${result.detail}`);
			return;
		}
		const shared = result.data;
		if (shared.dataset !== id) {
			refuse(
				`This shared view is of the dataset ${shared.dataset}, not this one: it was not applied.`,
			);
			return;
		}
		const read = readSharedView(shared);
		if (read.status !== 'ok') {
			refuse(
				`The shared view ${shared.name} could not be applied: ${read.status === 'unreadable' ? read.detail : 'it holds nothing'}.`,
			);
			return;
		}
		const missing = applySnapshot(read.view, true);
		consoles.start(read.queries);
		sharedApplied = true;
		// The picker names the view opened; only what it named that is gone is said here.
		session?.views.openedFromLink(shared);
		viewNotice = missing.length > 0 ? { text: missing.join(' '), problem: true } : null;
	}

	/** The first visit's arrangement. */
	const firstLayout = (): LayoutConfig => defaultLayout(fit);

	// A link to this same dataset (an in-app link, or Back and Forward to such a link's entry) does not remount
	// the page: the panels it names are brought in front once it has landed. The page's own address writes are
	// shallow `goto`s of what it already shows, and are not followed: one that lands after the layout has
	// changed again would bring back what the person just put away.
	afterNavigate((navigation) => {
		const to = navigation.to?.url;
		if (navigation.type !== 'link' && navigation.type !== 'popstate') return;
		if (!to || navigation.from === null || to.pathname !== location.pathname) return;
		const link = readDockLink(to.searchParams);
		if (arranged !== null) arranged = withLink(arranged, link);
	});

	// Another row opened than the one the task's link opened: the way back to the task goes.
	$effect(() => {
		const active = explore.active;
		if (fromTask === null || openedFrom === null || active === null || view === null) return;
		const keys = view.keyFields.map((k) => String(active[k] ?? ''));
		if (openedFrom.row === null || keys.join('\u0000') !== openedFrom.row.join('\u0000'))
			fromTask = null;
	});

	// The address follows the view: written once the layout is restored, so the link that opened the page
	// is read before anything is written over it. An effect, since the address is outside Svelte's state.
	// Written only while this page's dataset is the one the shared state holds and no navigation is under
	// way: another dataset's load fills that state before this page unmounts, and writing then would put
	// that dataset's view into this page's history entry.
	$effect(() => {
		const shown = arranged?.layout;
		if (shown === undefined || navigating.type !== null) return;
		if (explore.dataset !== id || (!isPlain && graphExplorer.dataset !== id)) return;
		if (isPlain && plain.facts?.id !== id) return;
		const query = addressOf(shown).toString();
		if (query === new URLSearchParams(location.search).toString()) return;
		// The page's own path as it was opened, whatever of the id it has percent-encoded: another spelling of it would
		// read as another page to whoever compares the two (`LeaveDescribing`, the root layout). A shallow replace: no
		// load runs, and Back still leaves the dataset.
		const href = `${page.url.pathname}?${query}${location.hash}`;
		// oxlint-disable-next-line svelte/no-navigation-without-resolve -- the page's own path
		goto(href, { state: page.state, shallow: true, replace: true }).catch(() => {
			// Refused only when another navigation overtook it, whose page writes its own address.
		});
	});

	/** The page's address for what is on screen with the dock showing `shown`: what the address effect writes, and
	 *  what a panel's row in the sidebar links to, with that panel brought in front (`asked`). An inspector is part of it
	 *  while the address names what it shows, which no plain table's does, or where it is what was asked for. */
	function addressOf(shown: LayoutConfig, asked: PanelId | null = null): URLSearchParams {
		const named = (panel: string | undefined): panel is PanelId =>
			panel !== undefined &&
			isPanelId(panel) &&
			(!isInspector(panel) || panel === asked || (selected && !isPlain));
		// A row is part of the view while something shows it: with the inspector closed, a link does not open it.
		const showing = inspecting(shown);
		const active = showing ? explore.active : null;
		/** A row a link opened that still waits for its search keeps its place in the address. */
		const linked = showing && active === null ? explore.linked : null;
		const time = active && view?.hasTime ? view.time(active) : null;
		const searched = isPlain ? { q: '', filters: plain.rows.filters } : explore.named;
		// The address as it is now (a shallow replace is not a navigation), not as the page opened.
		const here = new URLSearchParams(location.search);
		if (sharedApplied) here.delete('view');
		if (fromTask === null) for (const name of ORIGIN_PARAMS) here.delete(name);
		if (isPlain && plain.table !== null && Object.keys(plain.facts?.tables ?? {}).length > 1) {
			here.set('table', plain.table);
		}
		return writeDockLink(here, {
			setups: isPlain ? plain.setups : {},
			node: isPlain ? plain.linked : null,
			filters: searched.filters,
			only: onlyMatches(),
			q: isPlain ? plain.rows.q : searched.q || null,
			mode: searched.q ? (explore.spec.mode ?? null) : null,
			row:
				active && view
					? view.keyFields.map((k) => String(active[k] ?? ''))
					: linked
						? [...linked.keys]
						: null,
			doc: null,
			t: time ? time.start : (linked?.t ?? null),
			entity: isPlain ? null : graphExplorer.selectedId,
			thumbs: picturesShown,
			placement: crossFilter.picturePlacement,
			labels: isPlain ? [] : labels.shown(id),
			panels: shownPanels(shown).filter(named),
			max: named(shown.maximizedView) ? shown.maximizedView : null,
		});
	}

	/** Whether the reader may set this dataset's description, as the annotator answers it. */
	const hasFacts = $derived(data.facts !== null);
	const standing = $derived(hasFacts ? descriptorStanding(id) : null);
	const undescribable = $derived(
		describing.isEditing(id)
			? 'it is being described'
			: standing?.current
				? standing.current.may_set
					? undefined
					: (standing.current.refusal ?? 'you may not describe it')
				: standing?.error
					? `whether you may describe it could not be read: ${failureText(standing.error)}`
					: 'reading whether you may describe it',
	);

	$effect(() =>
		pageActions.offer(() => [
			{
				key: 'search',
				title: DATASET_KEYS.search.does,
				icon: Search,
				shortcut: DATASET_KEYS.search,
				run: () => void focusDatasetSearch(),
			},
			{
				key: 'describe',
				title: data.facts?.stamped ? 'Edit its description' : 'Describe this dataset',
				icon: FileText,
				unavailable: undescribable,
				run: () => describing.edit(id),
			},
		]),
	);

	/** The person's explicit choice to replace a stored layout that could not be read. */
	function resetLayout(): void {
		const fresh = firstLayout();
		autosave?.reset(fresh);
		unreadable = null;
		last = JSON.stringify(fresh);
		arranged = docked(fresh);
		void views?.refresh();
	}
</script>

<!-- Drawn by the shell from the values handed over alone (`#lib/shell/shown.svelte.ts`). -->
{#snippet viewPicker(picker: ComponentProps<typeof ViewPicker>)}
	<ViewPicker {...picker} />
{/snippet}

<!-- What kept an act on a view from happening, and what keeps the views from being read or listed. -->
{#snippet viewNotices(views: DockViews)}
	{#if views.phase === 'unreadable'}
		<!-- Never shown as "no saved views": that reads as empty and invites recreating work that is still there. -->
		<p class="note problem" role="status">
			<span>Your saved views could not be read ({views.detail}). They have not been changed.</span>
			<Button
				variant="secondary"
				size="xs"
				disabled={views.busy}
				title="Discard the saved views that could not be read, so views can be saved again"
				onclick={() => void views.reset()}>Reset views</Button
			>
		</p>
	{/if}
	{#if views.lastError !== null}
		<!-- Cleared by the next act that succeeds. -->
		<p class="note problem" role="status">{views.lastError}</p>
	{/if}
	{#if views.canShare && views.sharedProblem !== null}
		<p class="note problem" role="status">{views.sharedProblem}</p>
	{/if}
{/snippet}

<svelte:head><title>{titleOf(datasetName(id), 'Datasets')}</title></svelte:head>
<!-- Leaving or reloading the page writes a save the debounce still holds. -->
<svelte:window onpagehide={() => autosave?.flush()} onkeydown={onKeydown} />

<!-- The page's heading names the dataset; the dock's panels head themselves one level under it. -->
<h1 class="sr-only">{datasetName(id)}</h1>
<div class="wrap">
	<div class="dock">
		{#if fromTask}
			<p class="note" data-testid="from-task">
				<span>Opened from a task.</span>
				<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved by `#lib/item-link.ts` -->
				<a class="text-primary hover:underline" href={taskHref(fromTask)}>Back to the task</a>
			</p>
		{/if}
		<LeaveDescribing dataset={id} />
		{#if views}
			{@render viewNotices(views)}
		{/if}
		{#if unreadable}
			<p class="note problem" role="status">
				<span>
					Your saved layout could not be read ({unreadable}). It has not been changed; the default
					is shown and changes are not saved.
				</span>
				<Button variant="secondary" size="xs" onclick={resetLayout}>Reset layout</Button>
			</p>
		{:else if viewNotice}
			<p class={['note', { problem: viewNotice.problem }]} role="status">
				<span>{viewNotice.text}</span>
				<Button variant="ghost" size="xs" onclick={() => (viewNotice = null)}>Dismiss</Button>
			</p>
		{:else if linkProblem}
			<p class="note problem" role="status">
				<span>{linkProblem}</span>
				<Button variant="ghost" size="xs" onclick={() => (linkProblem = null)}>Dismiss</Button>
			</p>
		{:else if store && !store.persistent}
			<p class="note" role="status">
				This browser keeps no storage for this site: the layout and views last until the tab closes.
			</p>
		{/if}
		{#if narrowed.leftOut.length > 0}
			<p class="note problem" role="status">
				<span>{leftOutWords(narrowed.leftOut)}</span>
				<Button variant="ghost" size="xs" onclick={() => (narrowed.leftOut = [])}>Dismiss</Button>
			</p>
		{/if}
		{#if graphExplorer.unnamed !== null}
			<!-- A link's or a view's, found out once the graph answered, whichever panels are shown. -->
			<p class="note problem" role="status">
				<span>The graph’s node was not selected: {graphExplorer.unnamed}.</span>
				<Button variant="ghost" size="xs" onclick={() => (graphExplorer.unnamed = null)}
					>Dismiss</Button
				>
			</p>
		{/if}
		{#if arranged && views}
			<Dock
				bind:arranged
				{selected}
				dataset={id}
				facts={data.facts}
				{kind}
				{gates}
				savedViews={views}
				{view}
			/>
		{/if}
	</div>
</div>

<style>
	.wrap {
		display: flex;
		flex: 1 1 0;
		min-height: 0;
		width: 100%;
	}
	/* The dock fills a sized flex item; `min-height: 0` lets it shrink below its content. The stacking
	   context keeps anything the dock positions from painting over the shell's dropdowns. */
	.dock {
		display: flex;
		flex: 1 1 0;
		flex-direction: column;
		min-height: 0;
		min-width: 0;
		position: relative;
		z-index: 0;
		isolation: isolate;
	}
	.note {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.75rem;
		margin: 0;
		padding: 0.375rem 0.75rem;
		border-bottom: 1px solid var(--border);
		color: var(--muted-foreground);
		font-size: 0.75rem;
	}
	.note.problem {
		color: var(--destructive);
	}
</style>
