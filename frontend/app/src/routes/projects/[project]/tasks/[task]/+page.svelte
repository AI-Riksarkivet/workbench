<script lang="ts">
	/**
	 * One task's labeling page: the canvas over the task's unit, reached from the project's queue.
	 *
	 * The page names only the task; what it shows is read from the task's own record (its project, dataset, unit, media
	 * kind and captured ontology), so no link can point the canvas at an item the task does not hold. A URL naming
	 * another project than the task's goes to the task's own. The picture is a signed link the viewer makes for the
	 * person's own read; the annotations are the project's, read and written at the annotator's door with the project,
	 * the task and the dataset on every call (`#lib/api/annotations.api.ts`). The browser holds no store credential.
	 *
	 * ONE UNIT. A task's draft holds one unit's shapes, which the publish stamps with the task's first key, so the canvas
	 * opens that unit and says so when the item names more. A unit of a recording or a video opens its whole document
	 * on one time line, on the unit's own stretch: its regions and tracks are in seconds of the document.
	 *
	 * NAMES. The page reads the item's row and its dataset's declaration to call it by its document's title and where
	 * in it the item is, and names the breadcrumb's project and item so, the ids kept as their tooltips.
	 *
	 * WHO EDITS. The reader's permissions on the project and the task's state and holder decide whether the canvas takes
	 * edits (`readOnlyReason`); otherwise it opens read-only and says why. The doors decide on their own.
	 */
	import { who } from '#lib/shell/who.svelte.ts';
	import { untrack } from 'svelte';
	import { NO_TURNS } from '@workbench/explorer-api';
	import {
		corpusRows,
		fetchProject,
		fetchTask,
		firstOfWalk,
		pageTasks,
	} from '#lib/api/projects.api.ts';
	import {
		passParams,
		passWindow,
		readItemQuery,
		readPass,
		readPassCount,
		withPassCount,
		writeItemQuery,
	} from '#lib/projects/item-query.ts';
	import { datasetView } from '#lib/api/explore.api.ts';
	import { documentParts, documentTurns } from '#lib/api/timeline.api.ts';
	import { itemName } from '#lib/item-name.ts';
	import { exploreItemHref, searchOfTable } from '#lib/item-link.ts';
	import { nameCrumb } from '#lib/shell/crumb-names.svelte.ts';
	import type { CanvasMedia, Part } from '#lib/canvas/media.ts';
	import type { TaskDetail } from '#lib/api/projects.types.ts';
	import { afterNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import { linkWith } from '#lib/project.ts';
	import { titleOf } from '#lib/nav.ts';
	import { annotationsUrl } from '#lib/api/annotations.api.ts';
	import { mediaLinks } from '#lib/api/media.api.ts';
	import type { MediaItem, MediaLink } from '#lib/api/media-links.svelte.ts';
	import { gpuUnsupportedReason } from '@workbench/gpu/gpu-support';
	import { rowKeyFor } from '#lib/projects/corpus-rows.ts';
	import { ANNOTATOR_HINT } from '#lib/projects/presentation.ts';
	import { verdictDone } from '#lib/projects/event-words.ts';
	import { carryVerdict } from '#lib/projects/pass-verdict.ts';
	import { panelState } from '#lib/canvas/task-panel.ts';
	import LoadFailure from '#lib/shell/load-failure.svelte';
	import BehindNotice from '#lib/projects/BehindNotice.svelte';
	import ProjectStatus from '#lib/projects/ProjectStatus.svelte';
	import { gathered, projectLive, seldom, type LiveChange } from '#lib/api/live.svelte.ts';
	import { LiveList } from '#lib/projects/live-list.ts';
	import CanvasShell from '#lib/canvas/CanvasShell.svelte';
	import type { CanvasSaid } from '#lib/canvas/controller.svelte.ts';
	import { readOnlyReason } from '#lib/canvas/editability.ts';
	import {
		claimedStream,
		neighbour,
		passHref,
		streamPosition,
		taskCanvasHref,
		type StreamTask,
	} from '#lib/canvas/task-stream.ts';

	let { data } = $props();

	const projectId = $derived(page.params.project ?? '');
	const taskId = $derived(page.params.task ?? '');
	const link = $derived(linkWith(projectId));
	const exitHref = $derived(link(`/projects/${encodeURIComponent(projectId)}`));
	const me = $derived(who.me?.sub ?? null);

	let gpuReason = $state<string | null | undefined>(undefined);
	void gpuUnsupportedReason().then((reason) => (gpuReason = reason));

	const taskRead = $derived(fetchTask({ taskId }));
	const answer = $derived(taskRead.current);
	/** A transition the side panel made answers the task as it is now, shown until the next read of it. */
	let changed = $state<TaskDetail | null>(null);
	const task = $derived(changed?.task_id === taskId ? changed : answer?.ok ? answer.data : null);
	function ontaskchange(next: TaskDetail): void {
		changed = next;
		void taskRead.reread().then(() => (changed = null));
		void walkRead.reread();
		if (pass === 'review' && next.state !== 'in_review') void moveOn(next);
	}
	/** What the canvas says on arriving at the item a verdict moved the pass to, until the reader goes elsewhere. */
	let arrival = $state<{ taskId: string; text: string } | null>(null);
	afterNavigate((nav) => {
		if (arrival && nav.to?.params?.task !== arrival.taskId) arrival = null;
	});
	/** A review pass moves on once the item leaves review: to the first item still waiting in it as the annotator orders
	 *  it now, one more verdict counted in the address, or, with none left, back to the project's items to review. The first
	 *  waiting, not the decided item's neighbour: an item skipped earlier is still waiting, and an order by the judge
	 *  changes as items are judged mid-pass, so a neighbour from before the verdict may stand after items still left.
	 *  The verdict is said on the item the pass moves to, or on the list to review when it moves to none. */
	async function moveOn(decided: TaskDetail): Promise<void> {
		const done = verdictDone(decided.review_action);
		const said = done ? `${done}: ${name}.` : null;
		// Taken before the read: the walk read again meanwhile no longer holds the decided item, nor its neighbours.
		const near = neighbour(walkItems, taskId, 1) ?? neighbour(walkItems, taskId, -1);
		const head = await firstOfWalk(projectId, passParams(pass, passQuery, me).toString());
		const after = head.ok ? head.data : near;
		arrival = after && said ? { taskId: after.task_id, text: said } : null;
		if (after === null && said) carryVerdict(projectId, said);
		const moveTo =
			after === null ? reviewDoneHref : link(hrefWith(passCount.done + 1)(after, projectId));
		// oxlint-disable-next-line svelte/no-navigation-without-resolve -- the walk's hrefs are resolved (`linkWith`)
		void goto(moveTo);
	}
	const elsewhere = $derived(task !== null && task.project_id !== projectId);

	// LIVE (ADR 0040, 0054): what another person does to the open item appears. A change of its record (a claim, a submit,
	// a review) reads the task again; a save of its work is handed to the canvas, which reads it again or, with unsaved
	// edits of the reader's own, keeps them and says the item changed. A project closed or published is read again too. Of the other items the walk reads those it holds or
	// may now hold (`live-list.ts`), and is read whole for its place in a longer walk at most once every 15 s or so (`seldom`).
	// A burst (a bulk action tells one change per item) reads once (`gathered`). The feed is the task's own project's,
	// whatever the address names.
	//
	// EVERY READ HERE IS MADE BEHIND THE PAGE'S BACK (`reread`): one that reaches no answer leaves the item as it was
	// read, so the canvas and its unsaved edits stay, and the page says it could not be read again.
	let canvas = $state<CanvasShell | undefined>();
	/** What the canvas says, shown in the status bar. */
	let canvasSaid = $state.raw<CanvasSaid | null>(null);
	const feed = $derived(task && !elsewhere ? projectLive(task.project_id) : null);
	$effect(() => {
		if (!feed) return;
		const open = taskId;
		const whole = seldom(() => walkList.catchUp(), { waits: true });
		const reads = gathered<LiveChange | { kind: 'resync' }>((seen) => {
			if (seen.some(({ kind }) => kind !== 'task')) {
				void taskRead.reread();
				void walkRead.reread();
				void detailRead?.reread();
				return;
			}
			const changes = seen.filter((event): event is LiveChange => event.kind === 'task');
			if (changes.some(({ task: changedTask }) => changedTask === open)) void taskRead.reread();
			walkList.tell(changes);
			whole.ask();
		});
		const stop = feed.listen((event) => {
			if (event.kind === 'draft') {
				if (event.task === open) canvas?.remoteChange(event.revision ?? null);
				return;
			}
			if (event.kind === 'resync') canvas?.remoteChange(null);
			// A renewed lease changes nothing shown here.
			if (event.kind === 'resync' || !event.renewed) reads.add(event);
		});
		return () => {
			whole.stop();
			reads.stop();
			stop();
		};
	});
	// With the feed stopped, coming back to the window reads the item, its walk and its work again.
	let returnedAt = 0;
	function returned(): void {
		if (feed?.status !== 'lost') return;
		if (document.visibilityState !== 'visible' || Date.now() - returnedAt < 1000) return;
		returnedAt = Date.now();
		void taskRead.reread();
		void walkRead.reread();
		canvas?.remoteChange(null);
	}

	// A URL naming another project than the task's: the task's own page, so its queue and permissions are its project's.
	$effect(() => {
		if (!task || !elsewhere) return;
		const real = task.project_id;
		// oxlint-disable-next-line svelte/no-navigation-without-resolve -- `linkWith` resolves the path through `$app/paths`
		void goto(linkWith(real)(taskCanvasHref(task, real)), { replaceState: true });
	});

	const detailRead = $derived(task && !elsewhere ? fetchProject({ projectId }) : null);
	const permissions = $derived(
		detailRead?.current?.ok ? detailRead.current.data.permissions : null,
	);

	const instructions = $derived(
		detailRead?.current?.ok ? detailRead.current.data.project.instructions : '',
	);

	// THE WALK the canvas steps through, named by the address (`?pass=`, its filter beside it): the reader's own claims
	// (labeling, the default), the labeled work a browse filtered (read-only), or the work waiting for this reviewer.
	// The annotator filters it and answers the page around the open item, and where that page sits in the whole walk.
	const pass = $derived(readPass(page.url.searchParams));
	const passQuery = $derived(readItemQuery(page.url.searchParams));
	const WALK_PAGE = 200;
	const walkAsked = $derived({
		projectId,
		filter: passParams(pass, passQuery, me).toString(),
		limit: WALK_PAGE,
		around: taskId,
	});
	const walkRead = $derived(pageTasks(walkAsked));
	const walkList = new LiveList(() => ({ read: walkRead, asked: walkAsked }));
	const walkListing = $derived(walkRead.current?.ok ? walkRead.current.data : null);
	/** Why a read made behind the page's back left the item or its walk as last read, or null. */
	const behind = $derived(taskRead.behind ?? walkRead.behind);
	const walkItems = $derived(
		pass === 'label'
			? claimedStream(walkListing?.details ?? [], me, data.authEnabled)
			: (walkListing?.details ?? []),
	);
	const passFilter = $derived(writeItemQuery({ ...passQuery, page: 1 }, new URLSearchParams()));
	// A review pass counts where the reviewer is in it (`readPassCount`): how many waited when it started, and how many
	// they have judged since, carried from item to item in the address.
	const passCount = $derived(readPassCount(page.url.searchParams));
	const hrefWith =
		(done: number) =>
		(t: StreamTask, project: string): string =>
			pass === 'label'
				? taskCanvasHref(t, project)
				: passHref(
						t,
						project,
						pass,
						pass === 'review' ? withPassCount(passFilter, { ...passCount, done }) : passFilter,
					);
	const hrefOf = (t: StreamTask, project: string): string => hrefWith(passCount.done)(t, project);
	/** Where the page of the walk sits in the whole and how long the walk is: one window, which the arrows' place and the
	 *  strip's numbers both read, so they agree after every verdict. */
	const walkWindow = $derived(
		pass === 'review'
			? passWindow(passCount, walkListing?.offset ?? 0, walkListing?.matched ?? 0)
			: {
					offset: walkListing?.offset ?? 0,
					total: pass === 'label' ? walkItems.length : (walkListing?.matched ?? 0),
				},
	);
	const stream = $derived(streamPosition(walkItems, taskId, projectId, link, walkWindow, hrefOf));
	/** What the walk's controls are called: the arrows over the canvas, and the strip of its items. */
	const WALK_LABELS = {
		label: { nav: 'Your labeling queue', strip: 'Your claimed items' },
		browse: { nav: 'Browsing', strip: 'The items you browse' },
		review: { nav: 'Reviewing', strip: 'The items waiting for your review' },
	} as const;
	const reviewDoneHref = $derived(link(`/projects/${encodeURIComponent(projectId)}?tab=review`));
	const readOnlyWhy = $derived(
		task && permissions
			? pass === 'browse'
				? 'Browsing: the canvas is read-only.'
				: readOnlyReason(task, permissions, me, task.people)
			: null,
	);

	/** What the reader is doing with the item, as the heading says it: reviewing where the side panel says so, browsing
	 *  in a browse pass or wherever the canvas is read-only, labeling otherwise. Read from the panel's own state, so the
	 *  two never disagree. */
	const doing = $derived.by(() => {
		if (!task || !permissions || who.me === null) return null;
		const mode = panelState(task, permissions, me, { browsing: pass === 'browse' }).mode;
		if (mode === 'reviewing') return 'Reviewing';
		return mode === 'browsing' || readOnlyWhy !== null ? 'Browsing' : 'Labeling';
	});

	const unitKey = $derived(task?.source.keys[0] ?? null);
	const dataset = $derived(task?.source.where ?? null);
	const kind = $derived(task?.media.kind ?? 'image');
	const temporal = $derived(kind === 'audio' || kind === 'video');
	const textual = $derived(kind === 'text');
	const rowKey = $derived(unitKey === null ? null : rowKeyFor([unitKey]));

	// The item's own row and its dataset's declaration: its name, and on a recording or a video its own stretch.
	const viewRead = $derived(dataset ? datasetView(dataset) : null);
	const view = $derived(viewRead?.current ?? null);
	const rowsRead = $derived(
		dataset && rowKey
			? corpusRows({ dataset, table: task?.source.table ?? null, keys: [rowKey] })
			: null,
	);
	const row = $derived(rowsRead?.current?.rows[0] ?? null);
	const partsRead = $derived(
		dataset && rowKey ? documentParts({ dataset, docId: rowKey.doc_id }) : null,
	);
	const docParts = $derived(partsRead?.current?.ok ? partsRead.current.data : null);
	const turnsRead = $derived(
		dataset && rowKey && temporal ? documentTurns({ dataset, docId: rowKey.doc_id }) : null,
	);
	const name = $derived(view && row ? itemName(view, row) : (unitKey ?? taskId));
	/** The item in Explore, offered only while the viewer's descriptor door (`GET /api/datasets/{id}/descriptor`, read as
	 *  this person) answers the dataset: a dataset the person may not read, or that no longer opens with its
	 *  description, offers nothing. The link is navigation; the dataset page reads the dataset as the person again. */
	const explore = $derived.by(() => {
		if (!task || !dataset || unitKey === null || rowsRead?.current === undefined) return null;
		if (viewRead?.current === undefined || viewRead.error !== undefined) return null;
		// A recording's or a film's item opens at its own stretch, as the dock's own row links do.
		const at = view && row ? view.time(row) : null;
		const href = exploreItemHref(
			dataset,
			unitKey,
			view && searchOfTable(view, task.source.table ?? null),
			{ project: task.project_id, task: task.task_id, pass },
			at?.start ?? null,
		);
		return href === null ? null : { href, dataset };
	});

	const projectRead = $derived(task && !elsewhere ? fetchProject({ projectId }) : null);
	const projectName = $derived(
		projectRead?.current?.ok
			? projectRead.current.data.project.title || projectRead.current.data.project.slug
			: null,
	);
	// The breadcrumb names the project and the item, each by its path; the ids stay as their tooltips.
	$effect(() => {
		if (!projectName) return;
		return nameCrumb(`/projects/${encodeURIComponent(projectId)}`, {
			label: projectName,
			title: projectId,
		});
	});
	$effect(() => {
		if (!view || !row) return;
		return nameCrumb(
			`/projects/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}`,
			{ label: name, title: `task ${taskId} · ${unitKey ?? ''}` },
		);
	});

	/** On a recording or a video: its parts, its speakers and the item's own stretch, on the canvas's time line. */
	const timeParts = $derived.by<Part[]>(() => {
		if (!view || !temporal) return [];
		const time = view.descriptor.declared.time;
		if (!time || !docParts) return [];
		const out: Part[] = [];
		const own = row ? view.time(row) : null;
		// Read from the parts' columns: the declared start and end, and the body.
		const starts = docParts.numbers(time.start);
		const ends = docParts.numbers(time.end);
		const bodies = view.bodyField ? docParts.texts(view.bodyField) : [];
		for (let i = 0; i < docParts.length; i++) {
			const start = starts[i]!;
			const end = ends[i]!;
			if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
			out.push({
				start,
				end,
				text: bodies[i] ?? '',
				own: own !== null && start === own.start && end === own.end,
			});
		}
		return out;
	});
	const focus = $derived(view && row ? view.time(row) : null);

	/** What the viewer signs for the unit: a recording or a video plays its whole document; a picture is the unit's own
	 *  frame (or a document's thumbnail). Null for a text, which is its row's own text, and for a key naming no row. */
	const mediaItem = $derived.by((): MediaItem | null => {
		if (!dataset || unitKey === null || textual) return null;
		const key = rowKeyFor([unitKey]);
		if (key === null) return null;
		return temporal
			? { role: 'media', doc_id: key.doc_id }
			: key.keys.length === 0
				? { role: 'thumbnail', doc_id: key.doc_id }
				: { role: 'frame', doc_id: key.doc_id, keys: key.keys, frame_idx: 0 };
	});

	/** The unit's picture, signed for this reader; `signing` signs it afresh. */
	let signing = $state(0);
	const picture = $derived.by(() => {
		const fresh = signing > 0;
		const item = mediaItem;
		if (!dataset || item === null) return null;
		// Untracked: the loader's held links are reactive, and their answer must not re-run this and sign again.
		return untrack(() => mediaLinks.resolve(dataset, item, fresh));
	});

	/** A fresh link to the recording or video the canvas plays, asked for when the one it holds stopped serving. */
	function renewMedia(): Promise<MediaLink | null> {
		const item = mediaItem;
		if (!dataset || item === null) return Promise.resolve(null);
		return mediaLinks.resolve(dataset, item, true);
	}

	/** The media's link that serves now, signed anew by the loader shortly before the held one lapses. */
	function currentMedia(): Promise<MediaLink | null> {
		const item = mediaItem;
		if (!dataset || item === null) return Promise.resolve(null);
		return mediaLinks.resolve(dataset, item);
	}

	function mediaOf(url: string): CanvasMedia {
		if (!temporal || !rowKey || !dataset) return { kind: 'image', url };
		return {
			kind: kind === 'video' ? 'video' : 'audio',
			url,
			renew: renewMedia,
			current: currentMedia,
			dueIn: (url: string) => mediaLinks.dueIn(url),
			dataset,
			docId: rowKey.doc_id,
			parts: timeParts,
			turns: turnsRead?.current?.ok ? turnsRead.current.data : NO_TURNS,
			focus,
		};
	}

	// The item's other replicas (its consensus group), whose versions the canvas compares with its own.
	const groupRead = $derived(
		task?.replica_of
			? pageTasks({
					projectId,
					filter: new URLSearchParams({ group: task.replica_of }).toString(),
					limit: 10,
				})
			: null,
	);
	// Each named by the people the listing names, which its details share.
	const replicas = $derived.by(() => {
		const read = groupRead?.current;
		if (!read?.ok) return [];
		return (read.data.details ?? [])
			.filter((t) => t.task_id !== task?.task_id)
			.map((t) => ({ ...t, people: { ...read.data.people, ...t.people } }));
	});

	// What the project's judge said of the item's submission, read while the item is in review: the listing's page of
	// this one item (ADR 0026).
	const verdictRead = $derived(
		task?.state === 'in_review' && !elsewhere
			? pageTasks({ projectId, around: taskId, limit: 1, judge: true })
			: null,
	);
	const judgement = $derived(
		(verdictRead?.current?.ok ? (verdictRead.current.data.details ?? []) : []).find(
			(t) => t.task_id === taskId,
		)?.judgement ?? null,
	);
</script>

<!-- The tab names the item once it is read, never by its ids: a screen reader announces the title on arrival. -->
<svelte:head>
	<title
		>{view && row
			? titleOf(name, projectName ?? 'Projects')
			: titleOf(projectName ?? 'Projects')}</title
	>
</svelte:head>

{#snippet shell(media: CanvasMedia)}
	{#if task && dataset && unitKey !== null && permissions !== null}
		{#key task.task_id}
			<CanvasShell
				bind:this={canvas}
				{task}
				{unitKey}
				{media}
				itemName={name}
				{permissions}
				{instructions}
				{me}
				{ontaskchange}
				annotationsUrl={annotationsUrl({
					project: task.project_id,
					task: task.task_id,
					dataset,
					key: unitKey,
				})}
				readOnly={readOnlyWhy}
				person={me ?? 'anonymous'}
				{stream}
				arrival={arrival?.taskId === task.task_id ? arrival.text : null}
				walk={{
					items: walkItems,
					offset: walkWindow.offset,
					total: walkWindow.total,
					hrefOf,
					label: WALK_LABELS[pass].nav,
					stripLabel: WALK_LABELS[pass].strip,
					browsing: pass === 'browse',
				}}
				{exitHref}
				{explore}
				{link}
				{replicas}
				{judgement}
				onsaid={(said) => (canvasSaid = said)}
			/>
		{/key}
	{/if}
{/snippet}

<svelte:window onfocus={returned} />
<svelte:document onvisibilitychange={returned} />

<h1 class="sr-only">{doing ? `${doing} ${name}` : name}</h1>
<ProjectStatus
	project={detailRead?.current?.ok ? detailRead.current.data.project.state : null}
	live={feed?.status ?? null}
	canvas={canvasSaid}
/>
{#if behind !== null}
	<div class="flex flex-col gap-1 px-3 pt-1"><BehindNotice {behind} /></div>
{/if}
{#if gpuReason}
	<div
		class="text-muted-foreground flex flex-col items-center justify-center gap-1 p-6 text-center text-sm"
		data-testid="canvas-gpu-refusal"
	>
		<span class="text-destructive">{gpuReason}</span>
		<span>The labeling canvas draws with WebGPU. The project's queue works without it.</span>
		<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
		<a class="mt-2 underline underline-offset-2" href={exitHref}>Back to the project</a>
	</div>
{:else if answer === undefined || gpuReason === undefined || who.awaited}
	<p class="text-muted-foreground p-6 text-sm" role="status">Reading the item…</p>
{:else if !answer.ok && answer.status === 401}
	<!-- A 401 is a session that ended: the shell's one prompt asks to sign in again. -->
	<p class="text-muted-foreground p-6 text-sm" role="status" data-testid="task-signin">
		Your session ended: sign in again to read the item.
	</p>
{:else if !answer.ok && (answer.status === 403 || answer.status === 404)}
	<div class="flex flex-col gap-1 p-6 text-sm" data-testid="task-unseen">
		<p class="text-lg font-medium">No task {taskId} that you can see</p>
		<p class="text-muted-foreground">It does not exist, or you hold no role on its project.</p>
		<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
		<a class="mt-2 w-fit underline underline-offset-2" href={exitHref}>Back to the project</a>
	</div>
{:else if !answer.ok}
	<LoadFailure
		what="The item could not be read."
		detail={answer.detail}
		status={answer.status}
		hint={ANNOTATOR_HINT}
		onretry={() => void taskRead.refresh()}
	/>
{:else if who.failure !== null && who.failure.status !== 401}
	<LoadFailure
		what="Who you are to this project could not be read."
		detail={who.failure.detail}
		status={who.failure.status}
		hint={ANNOTATOR_HINT}
		onretry={() => void who.ask()}
	/>
{:else if task && !elsewhere}
	{#if kind !== 'image' && kind !== 'audio' && kind !== 'video' && kind !== 'text'}
		<p class="p-6 text-sm" data-testid="canvas-unsupported">
			This item is {kind}; its canvas is not in this app yet.
		</p>
	{:else if textual && (!view || !rowsRead?.current)}
		<p class="text-muted-foreground p-6 text-sm" role="status">Reading the item's text…</p>
	{:else if textual && rowsRead?.current?.failed}
		<LoadFailure
			what="The item's text could not be read."
			detail={rowsRead.current.failed.detail}
			status={rowsRead.current.failed.status}
			onretry={() => void rowsRead.refresh()}
		/>
	{:else if textual && permissions === null}
		<p class="text-muted-foreground p-6 text-sm" role="status">Reading your role on the project…</p>
	{:else if textual && dataset && unitKey !== null}
		{@render shell({
			kind: 'text',
			text: view?.bodyField == null ? null : row ? view.body(row) : '',
			why: view?.whyWithout('search.body') ?? null,
		})}
	{:else if temporal && (!view || !partsRead?.current || (turnsRead && !turnsRead.current) || (rowsRead && !rowsRead.current && !rowsRead.error))}
		<p class="text-muted-foreground p-6 text-sm" role="status">
			Reading the {kind === 'video' ? 'video' : 'recording'}'s time line…
		</p>
	{:else if !dataset || unitKey === null || picture === null}
		<p class="p-6 text-sm" data-testid="canvas-unsupported">
			This item names no dataset row to label.
		</p>
	{:else if permissions === null}
		<p class="text-muted-foreground p-6 text-sm" role="status">Reading your role on the project…</p>
	{:else}
		{#await picture}
			<p class="text-muted-foreground p-6 text-sm" role="status">
				Signing the {temporal ? kind : 'picture'}…
			</p>
		{:then signed}
			{#if signed.url === null}
				<LoadFailure
					what={`The ${temporal ? kind : 'picture'} could not be signed.`}
					detail={signed.detail}
					status={0}
					hint="The viewer signs the media: check that it is running and that you may read this dataset."
					onretry={() => (signing += 1)}
				/>
			{:else}
				{#if task.source.keys.length > 1}
					<p class="border-b px-3 py-1 text-xs" role="note" data-testid="canvas-one-unit">
						This item names {task.source.keys.length} units. A task's draft holds one unit's shapes, so
						the canvas opens its first: {name}.
					</p>
				{/if}
				{@render shell(mediaOf(signed.url))}
			{/if}
		{/await}
	{/if}
{/if}
