<script lang="ts">
	// The projects the reader can see, across every organisation they belong to, and those they label in elsewhere, each
	// with its state and progress, and the designer that creates one. Items arrive by being SENT into a project, from a
	// dataset's search or atlas.
	import { untrack } from 'svelte';
	import { afterNavigate, goto, replaceState } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { shapeTypeLabel } from '@workbench/labeling/shape-types';
	import { CLASS_LIST, LONGEST, SHOWN } from '#lib/field-limits.ts';
	import LoadFailure from '#lib/shell/load-failure.svelte';
	import { ANNOTATOR_HINT } from './presentation.ts';
	import { Button } from '@ui-kit/core/button';
	import { cardVariants } from '@ui-kit/core/card';
	import * as Empty from '@ui-kit/core/empty';
	import { Checkbox } from '@ui-kit/core/checkbox';
	import { Input } from '@ui-kit/core/input';
	import { NumberInput } from '@ui-kit/core/number-input';
	import { Textarea } from '@ui-kit/core/textarea';
	import { Progress } from '@ui-kit/core/progress';
	import { SearchInput } from '@ui-kit/core/search-input';
	import { Select } from '@ui-kit/core/select';
	import * as Sheet from '@ui-kit/core/sheet';
	import { Skeleton } from '@ui-kit/core/skeleton';
	import { StatusMark } from '@ui-kit/core/status-mark';
	import * as Tabs from '@ui-kit/core/tabs';
	import { toast } from '@ui-kit/core/toast';
	import * as ToggleGroup from '@ui-kit/core/toggle-group';
	import { FolderPlus, Lock, RefreshCw, SearchX, Users } from '@lucide/svelte';

	import { createProject, listProjects } from '#lib/api/projects.api.ts';
	import type { Project } from '#lib/api/projects.types.ts';
	import { PROJECT_STATE_LABELS, PROJECT_STATE_STATUS, taskProgress } from './presentation.ts';
	import {
		projectsShown,
		NONE_IN,
		STAGE_NAMES,
		stageAsked,
		stageCounts,
		stageSaid,
		STAGES,
		type ProjectQuery,
		type Stage,
	} from './project-list.ts';
	import { ProjectNaming, SHORT_NAME, SHORT_NAME_RULE } from '#lib/short-name.svelte.ts';
	import { told } from '#lib/told.ts';
	import { PROJECT_TEMPLATES, templateById } from './templates.ts';
	import ClassGroupCheck from './ClassGroupCheck.svelte';
	import ClassMeaning from './ClassMeaning.svelte';
	import ClassRowMenu from './ClassRowMenu.svelte';
	import { levelOf, parentOf } from './class-outline.ts';
	import { onNameTab } from './name-tab.ts';
	import TaskPreview from './TaskPreview.svelte';
	import {
		DRAW_TOOLS,
		type DraftClass,
		type TaskDraft,
		draftClasses,
		draftFaults,
		draftStanding,
		withTool,
		withTranscribe,
		draftToOntology,
		draftToYaml,
		newClass,
		rearranged,
		parseTaskYaml,
	} from './task-yaml.ts';
	import { counted } from '#lib/words.ts';

	/** The organisations the reader belongs to (`GET /me`): each one's projects are listed, and a new project is
	 *  created in one of them. */
	let { orgs }: { orgs: string[] } = $props();
	const ids = $props.id();

	// One read per organisation: a refusal or a failure is that organisation's, and the others still list.
	const reads = $derived(orgs.map((org) => ({ org, read: listProjects({ tenant: org }) })));
	// The projects the reader labels in across organisations: those of an organisation they do not belong to are listed
	// apart, since no organisation's list above holds them.
	const labelled = listProjects({ can: 'can_annotate' });
	const elsewhere = $derived(
		labelled.current?.ok
			? labelled.current.data.projects.filter((p) => !orgs.includes(p.tenant))
			: [],
	);

	const everyProject = $derived([
		...reads.flatMap(({ read }) => (read.current?.ok ? read.current.data.projects : [])),
		...elsewhere,
	]);
	const counts = $derived(stageCounts(everyProject));
	const reading = $derived(reads.some(({ read }) => read.loading) || labelled.loading);

	// WHAT IS ASKED is the address's (`?q=`, `stage=`), written in place as it changes, so a word typed is no step of
	// the history.
	const asked = (): ProjectQuery => ({
		q: page.url.searchParams.get('q') ?? '',
		stage: stageAsked(page.url.searchParams.get('stage')),
	});
	let query = $state.raw<ProjectQuery>(untrack(asked));
	afterNavigate(() => {
		query = asked();
	});
	function ask(change: Partial<ProjectQuery>): void {
		query = { ...query, ...change };
		const address = new URLSearchParams(location.search);
		for (const [name, value] of Object.entries({ q: query.q, stage: stageSaid(query.stage) }))
			if (value) address.set(name, value);
			else address.delete(name);
		// oxlint-disable-next-line svelte/no-navigation-without-resolve -- the same path, its query changed
		replaceState(address.size > 0 ? `?${address}` : location.pathname, page.state);
	}
	const narrowed = $derived(query.q.trim() !== '' || query.stage !== null);
	const found = $derived(projectsShown(everyProject, query).length);

	/** The organisation a new project is created in: the only one, or the one the reader picks. */
	let tenant = $derived(orgs[0] ?? '');

	const GRID = 'grid grid-cols-[repeat(auto-fill,minmax(19rem,1fr))] gap-4';

	let createOpen = $state(false);
	/** Open the designer, on `org` where one is named. */
	function newProject(org?: string): void {
		if (org !== undefined) tenant = org;
		createOpen = true;
	}
	let creating = $state(false);
	let createError = $state('');
	const naming = new ProjectNaming();
	let description = $state('');
	let instructions = $state('');
	let reviewRequired = $state(true);
	// Consensus v1: how many INDEPENDENT annotators label each sent item. N>1 seeds N replica
	// items per item at send; one annotator may hold at most one replica of a group.
	let consensusN = $state<number | null>(1);
	// The labeling TASK, specified at create — ONE document now (`LabelOntology`).
	//
	// The taxonomy and what is mandatory are separate properties of it: naming a class never makes it
	// required.
	let classesText = $state('');
	let shapeKind = $state('bbox');
	let classesRequired = $state(false);
	const SHAPE_KINDS = ['bbox', 'polygon', 'mask', 'segment', 'tag', 'text'];

	// PRESETS, aligned with Hugging Face pipeline ids by convention — `kind` is a free string
	// server-side, so this list is a starting vocabulary, not a closed enum. Picking one seeds the
	// tools each class gets; the enforceable contract is the classes themselves.
	let taskKind = $state('free');
	const TASK_PRESETS: Record<
		string,
		{ tools: string[]; attributes?: { name: string; type?: string; required?: boolean }[] }
	> = {
		'object-detection': { tools: ['bbox'] },
		'image-segmentation': { tools: ['polygon', 'mask'] },
		'image-classification': { tools: ['tag'] },
		'token-classification': { tools: ['text'] },
		'image-to-text': { tools: ['bbox', 'text'] },
		'document-question-answering': { tools: ['bbox', 'text'] },
		'reading-order': {
			tools: ['bbox'],
			attributes: [{ name: 'order', type: 'int', required: true }],
		},
	};

	const classNames = $derived(
		classesText
			.split(',')
			.map((c) => c.trim())
			.filter(Boolean),
	);

	// THE TEMPLATE GALLERY (finding 8). A template is a COMPLETE ontology — per-class tools,
	// typed attributes, relations — everything the free-form path below cannot author (it applies
	// one uniform tool list to every typed name). Picking one seeds an EDITABLE working copy:
	// "customize how the labeling task is supposed to look" means the template is a starting
	// point, not a contract you can only take or leave. 'custom' keeps the free-form path;
	// 'yaml' starts from a scaffold in the YAML view.
	let templateId = $state('custom');
	const pickedTemplate = $derived(templateById(templateId));

	// ONE working copy — `TaskDraft` — whichever view edits it. The FORM speaks the honest
	// vocabulary (draw / transcribe / span / tag — the wire's `tools` conflates the last three
	// and cannot say transcription at all); the YAML view is the full-power surface (typed
	// fields, relations, allow_empty) and the exchange format. Both views project the same
	// draft, so they cannot disagree.
	let draft = $state<TaskDraft>({ kind: '', classes: [], relations: [], allowEmpty: undefined });
	let editorView = $state<'form' | 'yaml'>('form');
	let yamlText = $state('');
	let yamlErrors = $state<string[]>([]);
	const STARTER_YAML = [
		'# The labeling task: what annotators mark, and how each label is captured.',
		'task: my-task',
		'labels:',
		'  - name: region',
		'    draw: [bbox] # bbox | polygon | mask | segment',
		'    transcribe: true # regions carry transcribed text',
		'  - name: person',
		'    span: true # marks ranges in the text (NER)',
		'  - name: damaged',
		'    tag: true # a whole-item choice',
		'',
	].join('\n');
	// Picking a template seeds the draft once, on the pick: editing the draft afterwards never restores the template.
	function pickTemplate(next: string): void {
		templateId = next;
		yamlErrors = [];
		if (next === 'yaml') {
			draft = parseTaskYaml(STARTER_YAML).draft;
			yamlText = STARTER_YAML;
			editorView = 'yaml';
			return;
		}
		const t = templateById(next);
		draft = {
			kind: t?.ontology.kind ?? '',
			classes: draftClasses(t?.ontology.classes ?? []),
			relations: (t?.ontology.relations ?? []).map((r) => ({
				name: r.name,
				from: [...r.from_classes],
				to: [...r.to_classes],
				directed: true,
				required: r.required ?? false,
			})),
			allowEmpty: t?.ontology.allow_empty,
		};
		editorView = 'form';
	}
	function showYaml(): void {
		yamlText = draftToYaml(draft);
		yamlErrors = parseTaskYaml(yamlText).errors;
		editorView = 'yaml';
	}
	/** Every valid parse lands in the draft at once; an invalid one shows its errors and leaves
	 *  the draft on the last valid state — and BLOCKS create, so what is sent is never silently
	 *  older than what is on screen. */
	function onYamlInput(text: string): void {
		yamlText = text;
		const { draft: parsed, errors } = parseTaskYaml(text);
		yamlErrors = errors;
		if (errors.length === 0) draft = parsed;
	}
	/** What stands in the way of the task as it is on screen; none can be created while it does. */
	const faults = $derived.by(() => {
		if (templateId === 'custom') return [];
		return editorView === 'yaml' ? yamlErrors : draftFaults(draft.classes);
	});
	/** Each class with what it takes from the ones above it, row for row. */
	const whole = $derived(draftStanding(draft.classes));
	const rearrange = (classes: readonly DraftClass[]): void => {
		draft.classes = rearranged(draft.classes, classes);
	};
	/** The surviving relations, live — edges whose endpoints were renamed or removed are dropped
	 *  at payload time, and the editor says so instead of letting the server refuse the create. */
	const liveRelations = $derived.by(() => {
		const names = new Set(draft.classes.map((c) => c.name.trim()));
		return draft.relations.filter((r) => [...r.from, ...r.to].every((n) => names.has(n)));
	});

	// Derived, not a function: a pure projection of taskKind + classesText + the two toggles, which
	// is exactly what $derived is for. One payload — there is nothing left for a second to disagree
	// with.
	const ontologyPayload = $derived.by(() => {
		// The EDITED working copy wins: the declarations as the person left them, whichever view
		// authored them. `draftToOntology` maps the vocabulary onto the wire document, dropping
		// classes that can produce nothing and edges naming a ghost endpoint (the server would
		// refuse the whole create over either).
		if (templateId !== 'custom') {
			const doc = draftToOntology(draft);
			return doc.classes.length > 0 || doc.kind ? doc : undefined;
		}
		if (classNames.length === 0 && taskKind === 'free') return undefined;
		const preset = TASK_PRESETS[taskKind];
		// The preset's tools when one is picked, else the single shape kind. Per-class tools are
		// expressible in the model and NOT yet authorable here — a real per-class editor is its own
		// piece of work, so every class currently gets the same list.
		const tools = preset?.tools ?? [shapeKind];
		return {
			...(taskKind === 'free' ? {} : { kind: taskKind }),
			classes: classNames.map((name) => ({
				name,
				tools,
				attributes: preset?.attributes ?? [],
				required: classesRequired,
			})),
		};
	});

	/** Told they belong to no organisation: only once the projects they label in are read and none of them is listed. */
	const inNoOrganisation = $derived(
		orgs.length === 0 && labelled.current?.ok === true && elsewhere.length === 0,
	);

	function refreshAll(): void {
		for (const { read } of reads) void read.refresh();
		void labelled.refresh();
	}

	/** A project's page. */
	const projectHref = (id: string): string =>
		resolve('/projects/[project]', { project: encodeURIComponent(id) });

	async function create(): Promise<void> {
		// A fault blocks create: of YAML the draft holds the LAST VALID state, and of the form's rows not all would be
		// sent, so either would make something else than is on screen.
		if (!tenant || !naming.short || creating || faults.length > 0) return;
		creating = true;
		createError = '';
		const result = await createProject({
			tenant,
			slug: naming.short,
			title: naming.title.trim(),
			description: description.trim(),
			instructions: instructions.trim(),
			review_required: reviewRequired,
			consensus_n: Math.min(5, Math.max(1, Math.round(consensusN ?? 1) || 1)),
			...(ontologyPayload ? { ontology: ontologyPayload } : {}),
		});
		creating = false;
		if (result.ok) {
			const { project_id: made, title: called, slug: named } = result.data;
			createOpen = false;
			toast.success(told('Created', called || named), {
				// oxlint-disable-next-line svelte/no-navigation-without-resolve -- `projectHref` resolves the route id
				action: { label: 'Open it', onClick: () => void goto(projectHref(made)) },
			});
			naming.clear();
			description = instructions = '';
			consensusN = 1;
			// The next project starts from a blank task too: a template or YAML left from this one would be created again
			// under the next title, whatever its own fields say.
			classesText = '';
			shapeKind = 'bbox';
			classesRequired = false;
			taskKind = 'free';
			pickTemplate('custom');
		} else {
			// 403 is a permission fact, not a form mistake — say which door closed.
			createError = result.detail;
		}
	}
</script>

<div class="relative flex w-full min-w-0 flex-1 flex-col overflow-y-auto">
	<div class="mx-auto flex w-full max-w-[100rem] flex-col gap-6 px-6 py-5">
		<header class="flex items-center gap-3">
			<h1 class="text-xl">Projects</h1>
			{#if everyProject.length > 0}
				<p class="text-muted-foreground text-sm tabular-nums" role="status">
					{narrowed ? `${found} of ${everyProject.length}` : everyProject.length}
				</p>
			{/if}
			<div class="ml-auto flex items-center gap-2">
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label="Refresh"
					title="Read the projects again"
					onclick={refreshAll}
				>
					<RefreshCw
						class={['size-3.5', reading && 'motion-safe:animate-spin'].filter(Boolean).join(' ')}
					/>
				</Button>
				<Button
					size="sm"
					disabled={orgs.length === 0}
					aria-describedby={inNoOrganisation ? 'projects-no-org' : undefined}
					onclick={() => newProject()}
				>
					<FolderPlus class="size-3.5" /> New project
				</Button>
			</div>
		</header>

		{#if everyProject.length > 0}
			<div
				class="bg-background sticky top-0 z-10 -my-2 flex flex-wrap items-center gap-2 py-2"
				role="search"
				aria-label="Find a project"
			>
				<SearchInput
					label="Search the projects"
					class="w-72"
					value={query.q}
					onValueChange={(q) => ask({ q })}
				/>
				<ToggleGroup.Root
					label="Stage"
					value={query.stage ?? 'all'}
					onValueChange={(stage) => ask({ stage: stage === 'all' ? null : (stage as Stage) })}
				>
					{#each STAGES as stage (stage)}
						<ToggleGroup.Item value={stage}
							>{STAGE_NAMES[stage]}
							<span class="text-muted-foreground text-xs tabular-nums">{counts[stage]}</span></ToggleGroup.Item
						>
					{/each}
					<ToggleGroup.Item value="all">All</ToggleGroup.Item>
				</ToggleGroup.Root>
			</div>
		{/if}

		{#if inNoOrganisation}
			<Empty.Root variant="card" data-testid="no-org">
				<Empty.Header>
					<Empty.Media variant="icon"><Users /></Empty.Media>
					<Empty.Title>You belong to no organisation.</Empty.Title>
					<Empty.Description id="projects-no-org">
						A project lives in an organisation, and an organisation's members see its projects. Ask
						an administrator of one to add you.
					</Empty.Description>
				</Empty.Header>
			</Empty.Root>
		{/if}

		{#if narrowed && found === 0 && everyProject.length > 0 && !reading}
			<Empty.Root variant="card">
				<Empty.Header>
					<Empty.Media variant="icon"><SearchX /></Empty.Media>
					<Empty.Title
						>{query.q.trim() === '' && query.stage !== null
							? NONE_IN[query.stage]
							: 'No project matches'}</Empty.Title
					>
				</Empty.Header>
				<Empty.Content
					><Button size="sm" variant="secondary" onclick={() => ask({ q: '', stage: null })}
						>Show every project</Button
					></Empty.Content
				>
			</Empty.Root>
		{/if}

		{#each reads as { org, read } (org)}
			{@const held = read.current?.ok ? read.current.data.projects : null}
			{@const shown = held ? projectsShown(held, query) : []}
			{#if held === null || held.length === 0 || shown.length > 0}
				<section class="flex flex-col gap-3" aria-labelledby="org-{org}">
					<h2 id="org-{org}" class="flex items-baseline gap-2.5 text-base">
						<span class="sr-only">Organisation </span>{org}
						{#if shown.length > 0}
							<span class="text-muted-foreground text-xs tabular-nums" aria-hidden="true"
								>{shown.length}</span
							>
						{/if}
					</h2>
					{#if !read.current}
						<p class="sr-only" role="status">Reading the projects…</p>
						<ul class={GRID} aria-hidden="true">
							{#each { length: 6 }, i (i)}
								<li class={cardVariants({ class: 'flex flex-col gap-3 p-4' })}>
									<Skeleton class="h-4 w-1/2" />
									<Skeleton class="h-3 w-3/4" />
									<Skeleton class="mt-3 h-1.5 w-full" />
									<Skeleton class="h-3 w-1/3" />
								</li>
							{/each}
						</ul>
					{:else if !read.current.ok}
						{#if read.current.status === 403 || read.current.status === 401}
							<Empty.Root variant="card" size="sm" data-testid="projects-refused">
								<Empty.Header>
									<Empty.Media variant="icon"><Lock /></Empty.Media>
									<Empty.Title>You may not list the projects of {org}.</Empty.Title>
									<Empty.Description class="break-words">{read.current.detail}</Empty.Description>
								</Empty.Header>
							</Empty.Root>
						{:else}
							<LoadFailure
								what="The projects of {org} could not be read."
								detail={read.current.detail}
								status={read.current.status}
								hint={ANNOTATOR_HINT}
								onretry={() => void read.refresh()}
							/>
						{/if}
					{:else if held?.length === 0}
						<Empty.Root variant="card" data-testid="no-projects">
							<Empty.Header>
								<Empty.Media variant="icon"><FolderPlus /></Empty.Media>
								<Empty.Title>No projects yet</Empty.Title>
								<Empty.Description>
									Create one, then send items into it from a dataset's search results or its atlas.
								</Empty.Description>
							</Empty.Header>
							<Empty.Content
								><Button size="sm" onclick={() => newProject(org)}>New project in {org}</Button
								></Empty.Content
							>
						</Empty.Root>
					{:else}
						{@render projectCards(shown, `Projects of ${org}`)}
					{/if}
				</section>
			{/if}
		{/each}

		{#if labelled.current && !labelled.current.ok}
			<LoadFailure
				what="The projects you label in could not be read."
				detail={labelled.current.detail}
				status={labelled.current.status}
				hint={ANNOTATOR_HINT}
				onretry={() => void labelled.refresh()}
			/>
		{:else if projectsShown(elsewhere, query).length > 0}
			<section class="flex flex-col gap-3" aria-labelledby="projects-elsewhere">
				<h2 id="projects-elsewhere" class="text-base">
					Projects you label in, in organisations you do not belong to
				</h2>
				{@render projectCards(projectsShown(elsewhere, query), 'Projects you label in elsewhere')}
				{#if labelled.current?.ok && labelled.current.data.truncated}
					<p class="text-muted-foreground text-xs" role="status">
						You label in more projects than the workbench lists at once; some are not shown.
					</p>
				{/if}
			</section>
		{/if}
	</div>
</div>

<!-- The designer beside the projects it adds to, wide enough for a task's labels and their preview. -->
<Sheet.Root bind:open={createOpen}>
	<Sheet.Content
		class="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-5xl"
		data-testid="create-task"
	>
		<Sheet.Header>
			<Sheet.Title>New project</Sheet.Title>
			<Sheet.Description
				>It starts as a draft: send it items, then open it for labeling.</Sheet.Description
			>
		</Sheet.Header>
		{@render createTaskPanel()}
	</Sheet.Content>
</Sheet.Root>

{#snippet projectCards(projects: Project[], label: string)}
	<ul class={GRID} aria-label={label}>
		{#each projects as project (project.project_id)}
			{@const progress = taskProgress(project.counts)}
			{@const name = project.title || project.slug}
			{@const stateSaid = PROJECT_STATE_LABELS[project.state]}
			<li class="min-w-0">
				<!-- `projectHref` resolves the route id. -->
				<!-- eslint-disable svelte/no-navigation-without-resolve -->
				<a
					href={projectHref(project.project_id)}
					class={cardVariants({ interactive: true, class: 'flex h-full flex-col gap-1 p-4' })}
				>
					<!-- eslint-enable svelte/no-navigation-without-resolve -->
					<span class="flex min-w-0 items-baseline justify-between gap-3">
						<span class="min-w-0 truncate text-base font-medium">{name}</span>
						<span class="inline-flex shrink-0 items-center gap-1.5 text-xs">
							<StatusMark tone={PROJECT_STATE_STATUS[project.state].tone} />{stateSaid}
						</span>
					</span>
					<!-- What it is, or failing that the slug that tells two of one title apart. -->
					<span
						class={['text-muted-foreground truncate text-xs', !project.description && 'font-mono']}
						title={project.description || project.slug}>{project.description || project.slug}</span
					>
					<span class="mt-auto flex flex-col gap-2 pt-4">
						{#if progress.total > 0}
							<Progress
								value={progress.done}
								max={progress.total}
								aria-label="Items finished in {name}"
							/>
						{/if}
						<span class="text-muted-foreground text-xs tabular-nums">
							{#if progress.total === 0}
								No items yet
							{:else}
								{progress.done.toLocaleString()} of {counted(
									progress.total,
									(project.consensus_n ?? 1) > 1 ? 'copy' : 'item',
									(project.consensus_n ?? 1) > 1 ? 'copies' : 'items',
								)} finished
							{/if}
							{#if project.publish_error && project.state !== 'publish_failed'}
								· <span class="text-destructive-ink">publish failed</span>
							{:else if project.state === 'publishing'}
								· {project.publish_progress ?? 'publishing…'}
							{/if}
						</span>
					</span>
				</a>
			</li>
		{/each}
	</ul>
{/snippet}

<!-- One mark of a class: filled where the class itself says it, an outline where it takes it from the one above. -->
{#snippet mark({
	said,
	on,
	from,
	about,
	id,
	press,
}: {
	said: string;
	on: boolean;
	/** The class whose it is, where this one says nothing. */
	from: string | null;
	about?: string;
	id: string;
	press: () => void;
})}
	{@const taken = on && from !== null}
	<Button
		variant={on && !taken ? 'secondary' : 'ghost'}
		size="xs"
		class={[
			'h-5 px-1.5 text-xs',
			taken &&
				'border-border-strong aria-pressed:text-muted-foreground aria-pressed:bg-transparent',
		]}
		aria-pressed={on}
		title={[about, taken ? `As ${from}` : ''].filter(Boolean).join('. ') || undefined}
		data-testid={id}
		onclick={press}
	>
		{said}
	</Button>
{/snippet}

{#snippet createTaskPanel()}
	<form
		class="grid min-h-0 flex-1 grid-rows-[1fr_auto] grid-cols-[minmax(15rem,2fr)_3fr] items-start gap-x-8 gap-y-4 overflow-y-auto px-4 pb-4"
		onsubmit={(e) => {
			e.preventDefault();
			void create();
		}}
	>
		<div class="flex flex-col gap-3">
			{#if orgs.length > 1}
				<div class="flex flex-col gap-1 text-sm">
					<span aria-hidden="true">Organisation</span>
					<Select
						bind:value={() => tenant, (org) => (tenant = org)}
						ariaLabel="Organisation"
						options={orgs.map((org) => ({ value: org, label: org }))}
					/>
				</div>
			{/if}
			<label class="flex flex-col gap-1 text-sm">
				<span>Title</span>
				<Input
					bind:value={naming.title}
					placeholder="e.g. Vasa portraits"
					maxlength={LONGEST.title}
					{...SHOWN}
				/>
			</label>
			<div class="flex flex-col gap-1 text-sm">
				<label for="{ids}-short"
					>Short name <span class="text-muted-foreground"
						>(what its published table is called by)</span
					></label
				>
				<Input
					id="{ids}-short"
					bind:value={() => naming.short, (name) => naming.write(String(name))}
					onblur={() => naming.left()}
					placeholder="e.g. vasa-portraits"
					required
					maxlength={LONGEST.shortName}
					pattern={SHORT_NAME}
					title={SHORT_NAME_RULE}
					aria-describedby="{ids}-short-rule"
				/>
				<span id="{ids}-short-rule" class="text-muted-foreground text-xs">{SHORT_NAME_RULE}</span>
			</div>
			<label class="flex flex-col gap-1 text-sm">
				<span>Description</span>
				<Textarea
					bind:value={description}
					rows={3}
					maxlength={LONGEST.description}
					placeholder="What is being labelled, and why"
				/>
			</label>
			<label class="flex flex-col gap-1 text-sm">
				<span
					>Instructions <span class="text-muted-foreground"
						>(how to label, read beside each item by everyone who labels here)</span
					></span
				>
				<Textarea
					bind:value={instructions}
					rows={3}
					maxlength={LONGEST.instructions}
					placeholder="e.g. Label every visible portrait; skip seals and marginalia."
				/>
			</label>
			<label class="flex flex-col gap-1 text-sm">
				<span
					>Consensus <span class="text-muted-foreground"
						>(annotators per item — 1 is ordinary, up to 5)</span
					></span
				>
				<NumberInput bind:value={consensusN} min={1} max={5} />
			</label>
			<label class="flex items-center gap-2 text-sm">
				<Checkbox bind:checked={reviewRequired} />
				Review required before a task is accepted
			</label>
		</div>

		<div class="flex flex-col gap-3">
			<label class="flex flex-col gap-1 text-sm">
				<span
					>Template <span class="text-muted-foreground"
						>(a complete task — per-class tools, attributes, relations)</span
					></span
				>
				<Select
					bind:value={() => templateId, pickTemplate}
					ariaLabel="Task template"
					options={[
						{ value: 'custom', label: 'Custom (type your own classes)' },
						{ value: 'yaml', label: 'Custom (define in YAML)' },
						...PROJECT_TEMPLATES.map((t) => ({ value: t.id, label: t.name })),
					]}
				/>
			</label>
			{#if templateId !== 'custom'}
				<!-- THE TASK EDITOR — one working copy, two views. The FORM speaks plain language:
				     a LABEL is what an annotator marks; HOW it is captured is stated per label
				     (drawn on the canvas / ranges in the text / a whole-item choice); TRANSCRIBE
				     declares that its regions carry transcribed text (the primary content, not a
				     tool and not a field); FIELDS are the typed extras (reading order, script).
				     The YAML view is the same draft as text — the full-power surface and the
				     copy-out/paste-in exchange format. -->
				<div
					class="border-border bg-muted/40 flex flex-col gap-2 rounded-md border p-2 text-xs"
					data-testid="template-summary"
				>
					<div class="flex items-start justify-between gap-2">
						<p class="text-muted-foreground">
							{pickedTemplate?.description ?? 'A task defined from scratch, in YAML.'}
						</p>
						<!-- The estate's Tabs primitive, not hand-rolled toggle buttons: Bits UI owns the
						     selected state and the keyboard interaction. Controlled, because switching TO
						     the YAML view must serialize the current draft first. -->
						<Tabs.Root
							value={editorView}
							onValueChange={(view) => (view === 'yaml' ? showYaml() : (editorView = 'form'))}
						>
							<Tabs.List class="h-6" aria-label="Editor view">
								<Tabs.Trigger value="form" class="px-2 text-xs" data-testid="task-view-form">
									Form
								</Tabs.Trigger>
								<Tabs.Trigger value="yaml" class="px-2 text-xs" data-testid="task-view-yaml">
									YAML
								</Tabs.Trigger>
							</Tabs.List>
						</Tabs.Root>
					</div>
					{#if editorView === 'yaml'}
						<Textarea
							class="min-h-72 font-mono text-xs leading-relaxed"
							value={yamlText}
							spellcheck="false"
							aria-label="Task definition YAML"
							data-testid="task-yaml"
							oninput={(e) => onYamlInput(e.currentTarget.value)}
						/>
						{#if faults.length === 0}
							<p class="text-muted-foreground text-xs">
								draw = geometry on the canvas · span = ranges in the text · tag = whole-item choice
								· transcribe = regions carry transcribed text · fields = typed extras per region ·
								parent = the label it stands under · group = only holds the ones under it
							</p>
						{/if}
					{:else}
						<div class="flex flex-col gap-2" data-class-rows>
							{#each draft.classes as row, i (i)}
								{@const level = levelOf(row)}
								{@const over =
									draft.classes[parentOf(draft.classes, i)]?.name.trim() || 'the class above'}
								{@const all = whole[i]!}
								{@const as = level > 0 && row.draw.length === 0 && !row.span && !row.tag}
								{@const inherited = all.fields.filter(
									(f) => !row.fields.some((own) => own.name === f.name),
								)}
								<div
									class="border-border/60 flex flex-col gap-1 border-b pb-1.5 last:border-b-0"
									style:margin-left={level > 0 ? `${level * 1.25}rem` : undefined}
									data-testid="template-class-row"
								>
									<div class="flex flex-wrap items-center gap-1.5">
										<Input
											size="xs"
											class="w-36"
											bind:value={row.name}
											aria-label="Class name"
											placeholder="class name"
											maxlength={LONGEST.className}
											data-class-name
											onkeydown={(e) => onNameTab(e, draft.classes, i, rearrange)}
										/>
										<label class="text-muted-foreground flex items-center gap-1 text-xs">
											<Checkbox
												bind:checked={row.required}
												aria-label="Required on every item"
												class="size-3"
											/>
											required
										</label>
										<ClassGroupCheck rows={draft.classes} {i} onchange={rearrange} />
										<span class="flex-1"></span>
										<ClassRowMenu rows={draft.classes} {i} onchange={rearrange} />
									</div>
									<div class="flex flex-wrap items-center gap-1">
										<span class="text-muted-foreground w-14 shrink-0 text-xs">drawn as</span>
										{#each DRAW_TOOLS as tool (tool)}
											{@render mark({
												said: shapeTypeLabel(tool),
												on: all.draw.includes(tool),
												from: as ? over : null,
												id: `class-${i}-tool-${tool}`,
												press: () => (draft.classes[i] = withTool(draft.classes, i, tool)),
											})}
										{/each}
										<span class="text-muted-foreground px-0.5">·</span>
										{@render mark({
											said: 'Transcribe',
											on: all.transcribe,
											from: level > 0 && row.transcribe === null ? over : null,
											about: 'Each region of this label carries transcribed text',
											id: `class-${i}-cap-transcribe`,
											press: () => (draft.classes[i] = withTranscribe(draft.classes, i)),
										})}
										{@render mark({
											said: 'Span',
											on: all.span,
											from: as ? over : null,
											about: 'Marks character ranges in the text (NER)',
											id: `class-${i}-cap-span`,
											press: () => (draft.classes[i] = withTool(draft.classes, i, 'text')),
										})}
										{@render mark({
											said: 'Tag',
											on: all.tag,
											from: as ? over : null,
											about: 'A whole-item choice — the classification chip bar',
											id: `class-${i}-cap-tag`,
											press: () => (draft.classes[i] = withTool(draft.classes, i, 'tag')),
										})}
									</div>
									<ClassMeaning
										name={row.name}
										bind:meaning={row.meaning}
										bind:example={row.example}
										inherited={all.meaningOf ? `${all.meaningOf}: ${all.meaning}` : ''}
									/>
									{#if all.fields.length}
										<div class="flex flex-wrap items-center gap-1">
											<span class="text-muted-foreground w-14 shrink-0 text-xs">fields</span>
											{#each [...inherited, ...row.fields] as field, f (f)}
												{@const detail = `${field.options.length ? field.options.join(' | ') : field.type}${field.required ? ' · required' : ''}`}
												<span
													class={[
														'border-border inline-flex items-center gap-1 rounded-xs border px-1.5 py-0.5 text-xs',
														inherited.includes(field) ? 'text-muted-foreground' : 'bg-background',
													]}
													title={inherited.includes(field)
														? 'From a class above it'
														: 'A typed per-region field — edit in the YAML view'}
												>
													{field.name}
													<span class="text-muted-foreground">{detail}</span>
												</span>
											{/each}
										</div>
									{/if}
								</div>
							{/each}
						</div>
						<div class="flex items-center justify-between gap-2">
							<Button
								variant="secondary"
								size="xs"
								data-testid="add-class"
								data-class-add
								onclick={() => (draft.classes = [...draft.classes, newClass()])}
							>
								+ Add label
							</Button>
							<span class="text-muted-foreground text-xs"
								>typed fields &amp; relations: the YAML view</span
							>
						</div>
					{/if}
					{#if faults.length}
						<ul class="text-destructive flex flex-col gap-0.5" data-testid="task-faults">
							{#each faults as fault, f (f)}<li>{fault}</li>{/each}
						</ul>
					{/if}
					{#if draft.relations.length}
						<p class="text-muted-foreground" data-testid="template-relations">
							relations: {liveRelations.length
								? liveRelations.map((r) => r.name).join(', ')
								: 'none'}
							{#if liveRelations.length < draft.relations.length}
								<span class="text-warning-ink">
									— {draft.relations.length - liveRelations.length} dropped (an endpoint class was renamed
									or removed)</span
								>
							{/if}
						</p>
					{/if}
				</div>
				<!-- LIVE, from the same draft either view edits — "customize how the labeling task
					     is supposed to look" needs to SHOW the look while it is being customized. -->
				<TaskPreview {draft} />
			{:else}
				<label class="flex flex-col gap-1 text-sm">
					<span
						>Label classes <span class="text-muted-foreground"
							>(comma-separated — the labeling task)</span
						></span
					>
					<Input
						bind:value={classesText}
						placeholder="e.g. person, ship, signature"
						{...CLASS_LIST}
					/>
				</label>
			{/if}
			{#if templateId === 'custom'}
				<!-- The free-form knobs are the CUSTOM path's; a template (or the YAML editor)
				     already answered all three, and dead controls under either would advertise
				     overrides that do not apply. -->
				<label class="flex flex-col gap-1 text-sm">
					<span>Marked as</span>
					<Select
						bind:value={shapeKind}
						ariaLabel="Marked as"
						options={SHAPE_KINDS.map((kind) => ({ value: kind, label: shapeTypeLabel(kind) }))}
					/>
				</label>
				<label class="flex flex-col gap-1 text-sm">
					<span
						>Task type <span class="text-muted-foreground"
							>(seeds each class's tools — enforced at submit)</span
						></span
					>
					<Select
						bind:value={taskKind}
						ariaLabel="Task type"
						options={[
							{ value: 'free', label: 'Free (no task type)' },
							...Object.keys(TASK_PRESETS).map((kind) => ({ value: kind, label: kind })),
						]}
					/>
				</label>
				<label class="flex items-center gap-2 text-sm">
					<Checkbox bind:checked={classesRequired} aria-label="Every class is required" />
					<span
						>Every class is required <span class="text-muted-foreground"
							>(each must appear on every completed item)</span
						></span
					>
				</label>
			{/if}
		</div>

		<div class="border-border col-span-full flex items-center justify-end gap-2 border-t pt-3">
			{#if createError}
				<p class="text-destructive mr-auto text-sm">{createError}</p>
			{/if}
			<Button type="button" variant="secondary" onclick={() => (createOpen = false)}>Cancel</Button>
			<Button type="submit" disabled={creating || faults.length > 0}>
				{creating ? 'Creating…' : 'Create project'}
			</Button>
		</div>
	</form>
{/snippet}
