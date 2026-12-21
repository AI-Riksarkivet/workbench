<script lang="ts">
	/**
	 * One project, in six screens chosen by the address (`?tab=`, each screen's filters beside it) from the sidebar's rows of
	 * the project, the chosen one named by its heading: its items (the data
	 * manager, `DataManager.svelte`), labelling many of the items open to the reader at once (the grid, `LabelGrid.svelte`:
	 * a screen of its own, because it lists the reader's own work rather than the project's, and its keys are its own), browsing its labeled work, reviewing what waits for the reader, its settings
	 * (what is labeled, the review and claim rules, who holds which role) and its publish. The annotator filters, counts
	 * and pages every list; the page reads the project and each person's part over all its items, and reads them again
	 * after every action.
	 *
	 * What the reader may do comes with the project's read (`permissions`, from the workbench's store): an action the
	 * reader's role does not allow is not offered, and the door refuses it regardless.
	 */
	import { page } from '$app/state';
	import { linkWith } from '#lib/project.ts';
	import { Badge } from '@ui-kit/core/badge';
	import { Button } from '@ui-kit/core/button';
	import { shapeTypeLabel } from '@workbench/labeling/shape-types';
	import { ArrowLeft, Inbox, Pencil, RefreshCw } from '@lucide/svelte';
	import {
		fetchMembers,
		fetchProject,
		fireProjectEvent,
		pageTasks,
	} from '#lib/api/projects.api.ts';
	import AdjudicationPanel from '#lib/projects/AdjudicationPanel.svelte';
	import AnnotatorMetrics from '#lib/projects/AnnotatorMetrics.svelte';
	import EditOntologyDialog from '#lib/projects/EditOntologyDialog.svelte';
	import MembersPanel from '#lib/projects/MembersPanel.svelte';
	import PublishPanel from '#lib/projects/PublishPanel.svelte';
	import ExportsPanel from '#lib/projects/ExportsPanel.svelte';
	import SendItemsDialog from '#lib/projects/SendItemsDialog.svelte';
	import DataManager from '#lib/projects/DataManager.svelte';
	import LabelGrid from '#lib/projects/LabelGrid.svelte';
	import BrowsePanel from '#lib/projects/BrowsePanel.svelte';
	import ReviewPanel from '#lib/projects/ReviewPanel.svelte';
	import SettingsPanel from '#lib/projects/SettingsPanel.svelte';
	import ModelOutcomes from '#lib/projects/ModelOutcomes.svelte';
	import {
		ANNOTATOR_HINT,
		EVENT_LABELS,
		EVERY_ROLE,
		PROJECT_STATE_LABELS,
		eventLabel,
		projectStateVariant,
		roleSummary,
	} from '#lib/projects/presentation.ts';
	import type { LegalEvent } from '#lib/api/projects.types.ts';
	import LoadFailure from '#lib/shell/load-failure.svelte';
	import BehindNotice from '#lib/projects/BehindNotice.svelte';
	import ProjectStatus from '#lib/projects/ProjectStatus.svelte';
	import { gathered, projectLive } from '#lib/api/live.svelte.ts';
	import { PROJECT_SCREENS, titleOf, type ProjectScreen } from '#lib/nav.ts';
	import { nameCrumb } from '#lib/shell/crumb-names.svelte.ts';

	let { data } = $props();

	const projectId = $derived(page.params.project ?? '');
	const me = $derived(data.me?.sub ?? null);

	const detailRead = $derived(fetchProject({ projectId }));
	// The project's index and each person's part over every item: the counts and names the screens share. Each screen reads
	// its own page of items.
	const contributorsRead = $derived(pageTasks({ projectId, details: false, contributors: true }));
	const answer = $derived(detailRead.current);
	const detail = $derived(answer?.ok ? answer.data : null);
	const contributors = $derived(
		contributorsRead.current?.ok ? contributorsRead.current.data : null,
	);
	const held = $derived(new Set(detail?.permissions ?? []));
	// Whether the deployment runs with authorization off, as the members read says (the same cached read the items'
	// assign dialog and Access take); only a manager may read the members, and with authorization off everyone manages.
	const membersRead = $derived(held.has('can_manage') ? fetchMembers({ projectId }) : null);
	const authorizationOff = $derived(
		membersRead?.current?.ok ? membersRead.current.data.authorization_off : false,
	);
	const classNames = $derived((detail?.project.ontology.classes ?? []).map((c) => c.name));

	// The open tab's panel, which holds its own reads (a page of items, a list), read again with the page's.
	let manager = $state<DataManager | undefined>();
	let labeler = $state<LabelGrid | undefined>();
	let browser = $state<BrowsePanel | undefined>();
	let reviewer = $state<ReviewPanel | undefined>();

	/** Read again the open tab's own reads (a page of items, a list); with `members` false, not the project's people,
	 *  whom a change of an item's work cannot alter. */
	function reloadPanel(members = true): void {
		manager?.reload(members);
		labeler?.reload();
		browser?.reload();
		reviewer?.reload();
	}

	/** Read again everything the page shows: the project, each person's part, and the open tab's own reads. */
	function refresh(): void {
		void detailRead.refresh();
		void contributorsRead.refresh();
		reloadPanel();
	}

	// LIVE (ADR 0040): what another person does in the project is told as it happens, and the page reads again what it
	// shows, at the doors it always read at. A burst of changes (a bulk action is one per item) reads once, when it
	// pauses, and at least once a second while it lasts (`gathered`). A save of an item's work changes neither the
	// project nor anyone's part in it (a save into a claim also renews it, told as a change of the item), so it reads
	// the open tab's items alone. These reads are made behind the page's back (`reread`): one that reaches no answer
	// leaves the page as it was and says so.
	const feed = $derived(projectLive(projectId));
	$effect(() => {
		const reads = gathered<'work' | 'all'>((seen) => {
			const all = seen.includes('all');
			if (all) {
				void detailRead.reread();
				void contributorsRead.reread();
			}
			reloadPanel(all);
		});
		const stop = feed.listen((event) => reads.add(event.kind === 'draft' ? 'work' : 'all'));
		return () => {
			reads.stop();
			stop();
		};
	});
	const behind = $derived(detailRead.behind ?? contributorsRead.behind);

	// Coming back to the window (its focus, or the browser tab shown again) reads the page again, so what another
	// person did meanwhile is not shown stale when the live feed is stopped; a burst of both events reads once.
	let returnedAt = 0;
	function returned(): void {
		if (document.visibilityState !== 'visible' || Date.now() - returnedAt < 1000) return;
		returnedAt = Date.now();
		void detailRead.reread();
		void contributorsRead.reread();
		reloadPanel();
	}

	// THE ADDRESS IS THE VIEW: the screen is `?tab=`, and each screen's filters ride beside it (`item-query.ts`). The
	// screens are chosen from the sidebar's rows of the project (`#lib/nav.ts`), whose links keep the project and leave
	// the other screen's filters behind.
	type Tab = ProjectScreen;
	const tab = $derived<Tab>(
		PROJECT_SCREENS.find((entry) => entry.id === page.url.searchParams.get('tab'))?.id ?? 'items',
	);
	/** The chosen screen's name, which heads it: the sidebar's row for it says the same. */
	const screenTitle = $derived(PROJECT_SCREENS.find((entry) => entry.id === tab)?.title ?? '');
	const TAB_CLASS = 'flex min-w-0 flex-col gap-4';

	// Past `frozen` a publish is being prepared against the answer set, so nothing may still change what this project
	// will publish: editing the ontology and removing an item are both that. The doors enforce each on their own.
	const stillMutable = $derived(
		detail?.project.state === 'draft' || detail?.project.state === 'labeling',
	);

	// The publish saga narrates its steps onto the project document, which moves no other signal: while the project is
	// publishing, it is read again every 2 s, and not at all once it settles.
	$effect(() => {
		if (detail?.project.state !== 'publishing') return;
		const timer = setInterval(refresh, 2000);
		return () => clearInterval(timer);
	});

	/** The header's transitions: what the project's state allows and the reader's role permits, except publish and
	 *  abandon_publish (the Publish tab offers each beside what it does) and send (its dialog takes the items). */
	const legal = $derived(
		(detail?.legal_events ?? []).filter((e: LegalEvent) => held.has(e.permission)),
	);
	const headerEvents = $derived(
		legal.filter(
			(e) => e.event !== 'publish' && e.event !== 'abandon_publish' && e.event !== 'send',
		),
	);
	const canSend = $derived(legal.some((e) => e.event === 'send'));
	const canPublish = $derived((detail?.legal_events ?? []).some((e) => e.event === 'publish'));

	let notice = $state('');
	let sendOpen = $state(false);
	let ontologyOpen = $state(false);
	let firing = $state(false);

	async function fireProject(event: string): Promise<void> {
		if (firing) return;
		firing = true;
		notice = '';
		const result = await fireProjectEvent({ projectId, event });
		firing = false;
		if (result.ok) refresh();
		// The door's words: a 403 names the missing role, a 409 the illegal edge.
		else notice = result.detail;
	}

	const name = $derived(detail ? detail.project.title || detail.project.slug : projectId);
	// The breadcrumb names the project by its title, its id the tooltip.
	$effect(() => {
		if (!detail) return;
		return nameCrumb(`/projects/${encodeURIComponent(projectId)}`, {
			label: name,
			title: projectId,
		});
	});
	// Back keeps this project as the reader's (`?project=`), as every in-app link does.
	const back = $derived(linkWith(projectId)('/projects'));
</script>

<svelte:window onfocus={returned} />
<svelte:document onvisibilitychange={returned} />

<!-- The tab names the project once it is read, never by its id: a screen reader announces the title on arrival. -->
<svelte:head><title>{detail ? titleOf(name, 'Projects') : titleOf('Projects')}</title></svelte:head>
<ProjectStatus project={detail?.project.state ?? null} live={feed.status} />

{#key projectId}
	{#if answer === undefined}
		<h1 class="sr-only">{projectId}</h1>
		<p class="text-muted-foreground p-6 text-sm" role="status">Reading the project…</p>
	{:else if !answer.ok && answer.status === 401}
		<h1 class="sr-only">{projectId}</h1>
		<!-- A 401 is a session that ended, not a project that is hidden: the shell's one prompt asks to sign in again. -->
		<p class="text-muted-foreground p-6 text-sm" role="status" data-testid="project-signin">
			Your session ended: sign in again to read the project.
		</p>
	{:else if !answer.ok && (answer.status === 403 || answer.status === 404)}
		<!-- A 403 and a 404 read the same: the annotator keeps a project's existence to those who may view it. -->
		<div class="flex flex-col gap-1 p-6 text-sm" data-testid="project-unseen">
			<h1 class="text-lg">No project {projectId} that you can see</h1>
			<p class="text-muted-foreground">It does not exist, or you hold no role on it.</p>
			<p class="text-muted-foreground break-words">Details: {answer.detail}</p>
			<!-- `back` resolves the path through `linkWith`, with the reader's project after it. -->
			<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
			<a class="mt-2 w-fit underline underline-offset-2" href={back}>Back to the projects</a>
		</div>
	{:else if !answer.ok}
		<h1 class="sr-only">{projectId}</h1>
		<LoadFailure
			what="The project could not be read."
			detail={answer.detail}
			hint={ANNOTATOR_HINT}
			onretry={refresh}
		/>
	{:else if detail}
		{@const project = detail.project}
		<div class="flex w-full min-w-0 flex-col gap-4 overflow-y-auto p-4 sm:p-6">
			<header class="flex flex-wrap items-start justify-between gap-3">
				<div class="flex min-w-0 items-start gap-2">
					<Button variant="ghost" size="icon-sm" href={back} aria-label="Back to the projects">
						<ArrowLeft class="size-4" />
					</Button>
					<div class="min-w-0">
						<h1 class="flex flex-wrap items-center gap-2 text-2xl break-words">
							{name}
							<Badge variant={projectStateVariant(project.state)}
								>{PROJECT_STATE_LABELS[project.state]}</Badge
							>
						</h1>
						<p class="text-muted-foreground font-mono text-xs break-all">
							{project.tenant} / {project.slug}
						</p>
						<p class="text-muted-foreground text-xs" data-testid="reader-role">
							{authorizationOff ? EVERY_ROLE : roleSummary(detail.permissions)}
						</p>
					</div>
				</div>
				<div class="flex flex-wrap items-center gap-2">
					<Button variant="outline" size="sm" onclick={refresh}>
						<RefreshCw class="size-3.5" /> Refresh
					</Button>
					{#if canSend}
						<Button variant="outline" size="sm" onclick={() => (sendOpen = true)}>
							<Inbox class="size-3.5" />
							{EVENT_LABELS['send']}
						</Button>
					{/if}
					{#each headerEvents as event (event.event)}
						<Button
							variant="outline"
							size="sm"
							disabled={firing}
							onclick={() => void fireProject(event.event)}
						>
							{eventLabel(event.event)}
						</Button>
					{/each}
				</div>
			</header>

			{#if project.description}
				<p class="text-muted-foreground max-w-3xl text-sm">{project.description}</p>
			{/if}
			{#if project.instructions}
				<div
					class="bg-muted/40 max-w-3xl rounded-md border px-3 py-2 text-sm"
					data-testid="instructions"
				>
					<h2 class="text-base">Instructions</h2>
					<p class="mt-1 whitespace-pre-line">{project.instructions}</p>
				</div>
			{/if}
			{#if notice}
				<p class="text-destructive text-sm break-words" role="alert">{notice}</p>
			{/if}
			<BehindNotice {behind} />

			<!-- The screen the address chooses (`?tab=`), reached from the sidebar's rows of the project; its name heads it. -->
			<section class="flex min-w-0 flex-col gap-3" aria-labelledby="project-screen">
				<h2 id="project-screen" class="text-xl" data-testid="project-screen">
					{screenTitle}
				</h2>

				{#if tab === 'items'}
					<div class={TAB_CLASS}>
						<AnnotatorMetrics
							rows={contributors?.contributors ?? []}
							people={contributors?.people ?? {}}
						/>
						<DataManager
							bind:this={manager}
							{projectId}
							permissions={detail.permissions}
							droppable={stillMutable && held.has('can_manage')}
							classes={classNames}
							contributors={contributors?.contributors ?? []}
							contributorPeople={contributors?.people ?? {}}
							{me}
							consensusN={project.consensus_n ?? 1}
							adjudications={project.adjudications ?? {}}
							sampling={project.sampling}
							onchanged={refresh}
						/>
					</div>
				{/if}

				{#if tab === 'label'}
					<div class={TAB_CLASS}>
						<LabelGrid
							bind:this={labeler}
							{projectId}
							permissions={detail.permissions}
							{me}
							classes={project.ontology.classes}
							sampling={project.sampling}
							onchanged={refresh}
						/>
					</div>
				{/if}

				{#if tab === 'browse'}
					<div class={TAB_CLASS}>
						<BrowsePanel
							bind:this={browser}
							{projectId}
							permissions={detail.permissions}
							{me}
							classes={classNames}
							consensusN={project.consensus_n ?? 1}
						/>
					</div>
				{/if}

				{#if tab === 'review'}
					<div class={TAB_CLASS}>
						<ReviewPanel
							bind:this={reviewer}
							{projectId}
							permissions={detail.permissions}
							{me}
							consensusN={project.consensus_n ?? 1}
						/>
					</div>
				{/if}

				{#if tab === 'settings'}
					<div class="{TAB_CLASS} max-w-3xl">
						<SettingsPanel
							{project}
							people={detail.people}
							mayManage={held.has('can_manage')}
							holdsItems={(contributors?.total ?? 0) > 0}
							onsaved={refresh}
						/>
						{#if held.has('can_manage')}
							<ModelOutcomes {projectId} />
						{/if}
						<section class="flex flex-col gap-2 border-t pt-3" data-testid="settings-labels">
							<h3 class="text-lg">Labels</h3>
							{#if project.ontology.kind}
								<div class="flex items-center gap-1.5 text-sm" data-testid="task-kind-chip">
									<span class="text-muted-foreground text-xs">Task type:</span>
									<Badge>{project.ontology.kind}</Badge>
								</div>
							{/if}
							{#if project.ontology.classes.length > 0}
								<div
									class="flex flex-wrap items-center gap-1.5 text-sm"
									data-testid="label-taxonomy"
								>
									{#each project.ontology.classes as labelClass (labelClass.name)}
										<!-- A class's name as its owner wrote it (no badge, which sets capitals), what draws it and whether
										     it is required beside it, muted. -->
										<span
											class="border-border inline-flex items-baseline gap-1 border px-1.5 py-0.5"
										>
											<span class={labelClass.required ? 'font-medium' : ''}>{labelClass.name}</span
											>
											{#if labelClass.tools.length > 0}
												<span class="text-muted-foreground text-xs"
													>· {labelClass.tools.map(shapeTypeLabel).join('/')}</span
												>
											{/if}
											{#if labelClass.required}
												<span class="text-muted-foreground text-xs">· required</span>
											{/if}
										</span>
									{/each}
								</div>
							{:else}
								<p class="text-muted-foreground text-sm">
									No labels are defined: any label may be drawn.
								</p>
							{/if}
							{#if project.ontology.relations.length > 0}
								<div class="flex flex-wrap items-center gap-1.5 text-sm" data-testid="relations">
									<span class="text-muted-foreground text-xs">Relations:</span>
									{#each project.ontology.relations as rel (rel.name)}
										<Badge variant="outline">{rel.name}</Badge>
									{/each}
								</div>
							{/if}
							{#if stillMutable && held.has('can_manage')}
								<div>
									<Button
										variant="outline"
										size="sm"
										data-testid="edit-ontology-trigger"
										onclick={() => (ontologyOpen = true)}
									>
										<Pencil class="size-3.5" />
										{project.ontology.classes.length > 0 ? 'Edit the labels' : 'Define the labels'}
									</Button>
								</div>
							{/if}
							<p class="text-muted-foreground text-xs">
								The labels change while the project takes work (draft or labeling). Items nobody has
								started take the new labels; an item someone has claimed, drawn on or submitted
								keeps the labels it was sent with, so its work is judged by them.
							</p>
						</section>
						<section class="border-t pt-3">
							{#if held.has('can_manage')}
								<MembersPanel {projectId} />
							{:else}
								<p class="text-muted-foreground text-sm" data-testid="members-not-shown">
									Who holds a role on this project is shown to its managers.
								</p>
							{/if}
						</section>
					</div>
				{/if}

				{#if tab === 'publish'}
					<div class="{TAB_CLASS} max-w-3xl">
						<PublishPanel
							{project}
							listing={contributors}
							contributors={contributors?.contributors ?? []}
							people={contributors?.people ?? {}}
							{canPublish}
							mayPublish={held.has('can_publish')}
							onchanged={refresh}
						/>
						<ExportsPanel
							{project}
							reach={detail.exports}
							settled={!!contributors?.may_publish && (contributors?.total ?? 0) > 0}
							mayManage={held.has('can_manage')}
							mayPublish={held.has('can_publish')}
							onchanged={refresh}
						/>
						<AdjudicationPanel
							{projectId}
							adjudications={project.adjudications ?? {}}
							mayManage={held.has('can_manage')}
							onchanged={refresh}
						/>
					</div>
				{/if}
			</section>
		</div>

		<SendItemsDialog {projectId} bind:open={sendOpen} onsent={refresh} />
		<EditOntologyDialog
			{projectId}
			ontology={project.ontology}
			bind:open={ontologyOpen}
			onsaved={refresh}
		/>
	{/if}
{/key}
