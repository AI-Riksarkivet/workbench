<script lang="ts">
	// What the reader opens the app on: what waits for them in their projects, each a press from its work, the publishes
	// that run or failed, and where they were last in this browser. The counts are the annotator's alone, so where it does
	// not answer this page says so, and the ways on stay.
	import { tick } from 'svelte';
	import { Database, FolderKanban, Inbox } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { cardVariants } from '@ui-kit/core/card';
	import * as Empty from '@ui-kit/core/empty';
	import { Skeleton } from '@ui-kit/core/skeleton';
	import { StatusMark } from '@ui-kit/core/status-mark';
	import { waitingForMe } from '#lib/api/waiting.api.ts';
	import { datasetName, toldApart } from '#lib/dataset-label.ts';
	import { DATA, HOME, WORK } from '#lib/nav-names.ts';
	import LoadFailure from '#lib/shell/load-failure.svelte';
	import type { Recent } from '#lib/shell/recents.ts';
	import { counted } from '#lib/words.ts';

	let {
		link,
		recents,
	}: {
		/** An app path's href, carrying the reader's project. */
		link: (path: string) => string;
		recents: { datasets: readonly Recent[]; projects: readonly Recent[] };
	} = $props();

	/** How many of each kind of place are offered. */
	const LATELY = 4;

	/** How many projects are listed before the reader asks for all: those with the most waiting, and the places they were
	 *  last still in view under them. */
	const FIRST = 6;
	let every = $state(false);
	let list = $state<HTMLUListElement>();
	/** List them all, the focus going on to the first added, since the button that had it goes. */
	async function showAll(): Promise<void> {
		const next = list?.children.length ?? 0;
		every = true;
		await tick();
		list?.children[next]?.querySelector('a')?.focus();
	}

	const ROW = 'flex items-center gap-3 px-4 py-2.5';
	const NAME = 'truncate hover:underline';

	const read = waitingForMe();
	const answer = $derived(read.current);
	const waiting = $derived(answer?.ok ? answer.data : null);
	const nothing = $derived(
		waiting !== null && waiting.projects.length === 0 && waiting.publishes.length === 0,
	);

	/** A project's organisation is said where what waits is of more than one. */
	const several = $derived(
		new Set([...(waiting?.projects ?? []), ...(waiting?.publishes ?? [])].map((w) => w.tenant))
			.size > 1,
	);

	const project = (id: string, tab?: string): string =>
		link(`/projects/${encodeURIComponent(id)}${tab === undefined ? '' : `?tab=${tab}`}`);

	const apart = $derived(
		toldApart(recents.datasets.map(({ id }) => ({ id, name: datasetName(id) }))),
	);
	const lately = $derived([
		...recents.datasets.slice(0, LATELY).map(({ id }) => ({
			key: `dataset ${id}`,
			name: datasetName(id),
			detail: apart.get(id),
			title: id,
			href: link(`/datasets/${encodeURIComponent(id)}`),
			icon: Database,
			kind: 'Dataset',
		})),
		...recents.projects.slice(0, LATELY).map(({ id, name }) => ({
			key: `project ${id}`,
			name,
			detail: undefined,
			title: id,
			href: project(id),
			icon: FolderKanban,
			kind: 'Project',
		})),
	]);

	/** Counted again when the reader comes back to the page. */
	function returned(): void {
		if (document.visibilityState === 'visible') void read.reread();
	}
</script>

<svelte:document onvisibilitychange={returned} />

{#snippet org(tenant: string)}
	{#if several}<span class="text-muted-foreground shrink-0 text-xs">{tenant}</span>{/if}
{/snippet}

{#snippet ways()}
	<div class="flex gap-2">
		<Button href={link('/datasets')} variant="secondary" size="sm">{DATA}</Button>
		<Button href={link('/projects')} variant="secondary" size="sm">{WORK}</Button>
	</div>
{/snippet}

<div class="flex w-full min-w-0 flex-1 flex-col overflow-y-auto">
	<div class="mx-auto flex w-full max-w-4xl flex-col gap-8 px-6 py-5">
		<h1 class="text-xl">{HOME}</h1>

		<section aria-labelledby="home-waiting" class="flex flex-col gap-3">
			<h2 id="home-waiting" class="text-sm font-medium">Waiting for you</h2>
			{#if answer?.ok === false}
				<LoadFailure
					what="What waits for you could not be counted."
					detail={answer.detail}
					status={answer.status}
					hint="Try again. Your projects and the datasets open from the menu."
					onretry={() => read.refresh()}
				/>
			{:else if waiting === null}
				<div class="flex flex-col gap-2" role="status" aria-label="Counting what waits for you">
					<Skeleton class="h-14 w-full" />
					<Skeleton class="h-14 w-full" />
				</div>
			{:else if nothing}
				<Empty.Root variant="card">
					<Empty.Header>
						<Empty.Media variant="icon"><Inbox /></Empty.Media>
						<Empty.Title>Nothing waits for you.</Empty.Title>
						<Empty.Description>
							Look at the datasets, or open a project to see its items.
						</Empty.Description>
					</Empty.Header>
					<Empty.Content>{@render ways()}</Empty.Content>
				</Empty.Root>
			{:else}
				<!-- eslint-disable svelte/no-navigation-without-resolve -- every href here is `link`'s, which resolves it -->
				<ul
					bind:this={list}
					class={[cardVariants(), 'divide-border divide-y']}
					aria-label="Waiting for you"
				>
					{#each waiting.publishes as publish (publish.project_id)}
						<li class={ROW}>
							<a class={NAME} href={project(publish.project_id)}>{publish.name}</a>
							{@render org(publish.tenant)}
							<span class="text-muted-foreground ml-auto flex items-center gap-1.5 text-xs">
								<StatusMark tone={publish.failed ? 'destructive' : 'accent'} size="sm" />
								{publish.failed ? 'Publish failed' : 'Publishing'}
							</span>
							<Button href={project(publish.project_id, 'publish')} variant="secondary" size="sm">
								{publish.failed ? 'See why' : 'See progress'}
							</Button>
						</li>
					{/each}
					{#each every ? waiting.projects : waiting.projects.slice(0, FIRST) as found (found.project_id)}
						<li class={ROW}>
							<a class={NAME} href={project(found.project_id)}>{found.name}</a>
							{@render org(found.tenant)}
							<span class="ml-auto flex gap-2">
								{#if found.to_review > 0}
									<Button href={project(found.project_id, 'review')} variant="secondary" size="sm">
										Review {counted(found.to_review, 'item')}
									</Button>
								{/if}
								{#if found.to_label > 0}
									<Button href={project(found.project_id, 'label')} variant="secondary" size="sm">
										Label {counted(found.to_label, 'item')}
									</Button>
								{/if}
							</span>
						</li>
					{/each}
				</ul>
				{#if !every && waiting.projects.length > FIRST}
					<Button variant="ghost" size="sm" class="self-start" onclick={showAll}>
						Show all {waiting.projects.length.toLocaleString()} projects
					</Button>
				{/if}
				<!-- eslint-enable svelte/no-navigation-without-resolve -->
				{#if waiting.truncated}
					<p class="text-muted-foreground text-xs">
						You work in more projects than are counted here. {WORK} lists them all.
					</p>
				{/if}
			{/if}
		</section>

		{#if lately.length > 0}
			<section aria-labelledby="home-lately" class="flex flex-col gap-3">
				<h2 id="home-lately" class="text-sm font-medium">Where you were last</h2>
				<ul class="grid grid-cols-2 gap-1" aria-labelledby="home-lately">
					{#each lately as place (place.key)}
						<li>
							<!-- eslint-disable svelte/no-navigation-without-resolve -- resolved by `link` -->
							<a
								href={place.href}
								title={place.title}
								class="hover:bg-control-hover flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-sm"
							>
								<place.icon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
								<span class="sr-only">{place.kind}</span>
								<span class="truncate">{place.name}</span>
								{#if place.detail}
									<span class="text-muted-foreground truncate text-xs">{place.detail}</span>
								{/if}
							</a>
							<!-- eslint-enable svelte/no-navigation-without-resolve -->
						</li>
					{/each}
				</ul>
			</section>
		{/if}
	</div>
</div>
