<script lang="ts">
	// THE COMMAND PALETTE: from any page, by Ctrl+K (⌘K) or the header's button, to any place of the app by its name: the
	// open object's panels or screens, the places opened lately, and, once something is typed, every dataset and project
	// the reader can see. It goes to places and does nothing else, as the sidebar does.
	//
	// The datasets and projects are the lists' own reads, made when the palette first opens and shared with the pages
	// that show them, so a page never pays for a palette nobody opened. What a source or an organisation does not answer
	// is missing here and said on its own page.
	import { Database, FolderKanban } from '@lucide/svelte';
	import { Kbd } from '@ui-kit/core/kbd';
	import * as Command from '@ui-kit/core/command';
	import { datasetName, datasetParts, readableName, toldApart } from '#lib/dataset-label.ts';
	import { fetchDatasets } from '#lib/api/datasets.api.ts';
	import { listProjects } from '#lib/api/projects.api.ts';
	import type { IconComponent, PageNav, PageNavLeaf } from './nav-config.ts';
	import { asksForPalette, matching } from './palette.ts';
	import type { Recent } from './recents.ts';

	let {
		open = $bindable(false),
		link,
		pageNav,
		orgs,
		recents,
	}: {
		open?: boolean;
		/** An app path's href, carrying the reader's project. */
		link: (path: string) => string;
		pageNav: PageNav;
		/** The organisations whose projects the reader may list. */
		orgs: readonly string[];
		recents: { datasets: readonly Recent[]; projects: readonly Recent[] };
	} = $props();

	interface Place {
		key: string;
		name: string;
		/** What tells it apart from another dataset of its name, in words, said before it. */
		apart?: string;
		/** What it is for certain: a dataset's id, a project's organisation and slug. */
		detail?: string;
		href: string;
		icon: IconComponent;
	}

	let term = $state('');
	const asked = $derived(term.trim() !== '');

	const datasetPlace = (id: string, name: string, apart?: string): Place => ({
		key: `dataset ${id}`,
		name,
		...(apart === undefined ? {} : { apart }),
		detail: id,
		href: link(`/datasets/${encodeURIComponent(id)}`),
		icon: Database,
	});
	const projectPlace = (id: string, name: string, detail?: string): Place => ({
		key: `project ${id}`,
		name,
		...(detail === undefined ? {} : { detail }),
		href: link(`/projects/${encodeURIComponent(id)}`),
		icon: FolderKanban,
	});

	const latelyApart = $derived(
		toldApart(
			recents.datasets
				.filter(({ id }) => datasetParts(id).namespace !== null)
				.map(({ id }) => ({ id, tables: [] })),
		),
	);
	const lately = $derived([
		...recents.datasets.map(({ id }) =>
			datasetPlace(
				id,
				datasetParts(id).namespace === null ? datasetName(id) : readableName(id),
				latelyApart.get(id),
			),
		),
		...recents.projects.map(({ id, name }) => projectPlace(id, name)),
	]);

	const datasetsRead = $derived(open ? fetchDatasets() : null);
	const projectReads = $derived(open ? orgs.map((tenant) => listProjects({ tenant })) : []);
	const listed = $derived((datasetsRead?.current?.sources ?? []).flatMap((s) => s.datasets));
	const listedApart = $derived(toldApart(listed));
	const datasets = $derived(
		listed.map((d) => datasetPlace(d.id, readableName(d.id, d.tables), listedApart.get(d.id))),
	);
	const projects = $derived(
		projectReads.flatMap((read) =>
			read.current?.ok
				? read.current.data.projects.map((p) =>
						projectPlace(p.project_id, p.title || p.slug, `${p.tenant} / ${p.slug}`),
					)
				: [],
		),
	);
	const pages = $derived<Place[]>([
		{ key: 'page datasets', name: 'Datasets', href: link('/datasets'), icon: Database },
		{ key: 'page projects', name: 'Projects', href: link('/projects'), icon: FolderKanban },
	]);
	const rows = $derived(
		matching(
			(pageNav.rows?.items ?? []).map((leaf) => ({ name: leaf.title, leaf })),
			term,
		).map((row) => row.leaf),
	);
	/** Everything but the open object's own rows, in groups: what was opened lately until something is typed, then every
	 *  place that matches. */
	const groups = $derived(
		(asked
			? [
					{ heading: 'Datasets', places: matching(datasets, term) },
					{ heading: 'Projects', places: matching(projects, term) },
					{ heading: 'Pages', places: matching(pages, term) },
				]
			: [
					{ heading: 'Recent', places: lately },
					{ heading: 'Pages', places: pages },
				]
		).filter((group) => group.places.length > 0),
	);

	const reading = $derived(
		(datasetsRead !== null && !datasetsRead.current && !datasetsRead.error) ||
			projectReads.some((read) => read.current === undefined),
	);

	/** What could not be read, so a word that finds nothing is not taken for a word on what there is. */
	const missed = $derived(
		[
			datasetsRead?.error && !datasetsRead.current ? 'the datasets' : null,
			projectReads.some((read) => read.current?.ok === false) ? 'some projects' : null,
		].filter((what) => what !== null),
	);

	/** Closed, it forgets what was typed: it opens on the recent places. */
	function close(): void {
		open = false;
		term = '';
	}
	/** Open or close it by the key, whatever page has the focus: taken before the page's own keys, and left alone while
	 *  another dialog holds the page. */
	function onkeydown(e: KeyboardEvent): void {
		if (!asksForPalette(e)) return;
		if (
			!open &&
			document.querySelector(
				'[role="dialog"][data-state="open"][aria-modal="true"], [role="alertdialog"][data-state="open"]',
			)
		)
			return;
		e.preventDefault();
		e.stopPropagation();
		if (open) close();
		else open = true;
	}
	/** A row that acts on its page (a dataset's panel) runs its act; any other is a link. */
	function pick(leaf: PageNavLeaf): void {
		close();
		leaf.onselect?.();
	}
</script>

<svelte:window onkeydowncapture={onkeydown} />

{#snippet place({ key, name, apart, detail, href, icon: Icon }: Place)}
	<Command.LinkItem value={key} {href} onSelect={close}>
		<Icon class="text-muted-foreground size-4" aria-hidden="true" />
		<span class="truncate"
			>{#if apart}<span class="text-muted-foreground">{`${apart} / `}</span>{/if}{name}</span
		>
		{#if detail}
			<span class="text-muted-foreground ms-auto max-w-[60%] truncate font-mono text-xs"
				>{detail}</span
			>
		{/if}
	</Command.LinkItem>
{/snippet}

<Command.Dialog
	bind:open
	onOpenChange={(next) => {
		if (!next) term = '';
	}}
	label="Go to"
	description="Type the name of a dataset, a project or a screen, and press Enter to go there."
	noun={{ one: 'place', other: 'places' }}
	shouldFilter={false}
	class="sm:max-w-2xl"
>
	<Command.Input
		bind:value={term}
		placeholder="Go to a dataset, a project or a screen…"
		hint="Esc"
	/>
	<Command.List class="max-h-[26rem]">
		{#if pageNav.rows && rows.length > 0}
			<Command.Group heading={pageNav.rows.label}>
				{#each rows as leaf (leaf.key ?? leaf.title)}
					{#if leaf.unavailable !== undefined || leaf.onselect}
						<Command.Item
							value={leaf.key ?? leaf.title}
							disabled={leaf.unavailable !== undefined}
							onSelect={() => pick(leaf)}
						>
							<leaf.icon class="text-muted-foreground size-4" aria-hidden="true" />
							{leaf.title}
							{#if leaf.unavailable !== undefined}
								<span class="text-muted-foreground ms-auto truncate text-xs"
									>{leaf.unavailable}</span
								>
							{/if}
						</Command.Item>
					{:else}
						<Command.LinkItem value={leaf.key ?? leaf.title} href={leaf.href} onSelect={close}>
							<leaf.icon class="text-muted-foreground size-4" aria-hidden="true" />
							{leaf.title}
						</Command.LinkItem>
					{/if}
				{/each}
			</Command.Group>
		{/if}
		{#each groups as group (group.heading)}
			<Command.Group heading={group.heading}>
				{#each group.places as item (item.key)}{@render place(item)}{/each}
			</Command.Group>
		{/each}
	</Command.List>
	{#if reading && asked}
		<Command.Loading>Reading the datasets and projects…</Command.Loading>
	{:else}
		<Command.Empty
			>{missed.length > 0
				? `Nothing read so far is called that; ${missed.join(' and ')} could not be read just now.`
				: 'No dataset, project or screen is called that.'}</Command.Empty
		>
	{/if}
	<!-- What the keys do. The sheet of every shortcut (#148) is reached from this line. -->
	<div
		class="border-border text-muted-foreground flex items-center gap-4 border-t px-3 py-2 text-xs"
		aria-hidden="true"
	>
		<span><Kbd>↑ ↓</Kbd> move</span>
		<span><Kbd>Enter</Kbd> go there</span>
	</div>
</Command.Dialog>
