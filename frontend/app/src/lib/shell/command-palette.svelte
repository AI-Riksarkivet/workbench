<script lang="ts">
	// THE COMMAND PALETTE: from any page, by Ctrl+K (⌘K) or the header's button, to any place of the app by its name: the
	// open object's panels or screens, the places opened lately, and, once something is typed, every dataset and project
	// the reader can see. Beside the places it lists what the open page offers to do now (`page-actions.svelte.ts`), one
	// that cannot be done now disabled with why; the sheet of every shortcut is opened from its foot.
	//
	// The datasets and projects are the lists' own reads, made when the palette first opens and shared with the pages
	// that show them, so a page never pays for a palette nobody opened. What a source or an organisation does not answer
	// is missing here and said on its own page.
	import { Database, FolderKanban, House } from '@lucide/svelte';
	import { BitsConfig } from 'bits-ui';
	import { Kbd } from '@ui-kit/core/kbd';
	import { Button } from '@ui-kit/core/button';
	import * as Command from '@ui-kit/core/command';
	import { datasetName, toldApart } from '#lib/dataset-label.ts';
	import { fetchDatasets } from '#lib/api/datasets.api.ts';
	import { listProjects } from '#lib/api/projects.api.ts';
	import { DATA, HOME, WORK } from '#lib/nav-names.ts';
	import type { IconComponent, PageNav, PageNavLeaf } from './nav-config.ts';
	import { asksForPalette, matching } from './palette.ts';
	import Keycaps from '@workbench/keys/Keycaps.svelte';
	import { pageActions } from './page-actions.svelte.ts';
	import { hearKeysInPopouts, palette } from './popouts.svelte.ts';
	import { EVERYWHERE, shortcuts } from './shortcuts.svelte.ts';
	import type { Recent } from './recents.ts';

	let {
		link,
		pageNav,
		orgs,
		recents,
	}: {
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

	const datasetPlace = (id: string, apart?: string): Place => ({
		key: `dataset ${id}`,
		name: datasetName(id),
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

	const apart = (of: readonly { id: string }[]) =>
		toldApart(of.map(({ id }) => ({ id, name: datasetName(id) })));
	const latelyApart = $derived(apart(recents.datasets));
	const lately = $derived([
		...recents.datasets.map(({ id }) => datasetPlace(id, latelyApart.get(id))),
		...recents.projects.map(({ id, name }) => projectPlace(id, name)),
	]);

	const datasetsRead = $derived(palette.open ? fetchDatasets() : null);
	const projectReads = $derived(palette.open ? orgs.map((tenant) => listProjects({ tenant })) : []);
	const listed = $derived((datasetsRead?.current?.sources ?? []).flatMap((s) => s.datasets));
	const listedApart = $derived(apart(listed));
	const datasets = $derived(listed.map(({ id }) => datasetPlace(id, listedApart.get(id))));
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
		{ key: 'page home', name: HOME, href: link('/'), icon: House },
		{
			key: 'page datasets',
			name: DATA,
			detail: 'Datasets',
			href: link('/datasets'),
			icon: Database,
		},
		{
			key: 'page projects',
			name: WORK,
			detail: 'Projects',
			href: link('/projects'),
			icon: FolderKanban,
		},
	]);
	const rows = $derived(
		matching(
			(pageNav.rows?.groups ?? [])
				.flatMap(({ items }) => items)
				.map((leaf) => ({ name: leaf.title, detail: leaf.about ?? '', leaf })),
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

	const acts = $derived(
		palette.open
			? matching(
					pageActions.all.map((act) => ({ name: act.title, act })),
					term,
				)
			: [],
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
		palette.open = false;
		term = '';
	}
	/** What was chosen, done once the palette has gone and given the focus back, so what it does may take the focus. */
	let chosen: (() => void) | null = null;
	function whenGone(): () => void {
		return () => {
			const act = chosen;
			chosen = null;
			if (act) setTimeout(act);
		};
	}
	function openSheet(): void {
		const asked = palette.in;
		choose(() => shortcuts.show(asked));
	}
	/** Do what is done in the page, asking for its window, which may lie behind the one the palette was opened in. */
	function doInPage(act: () => void): void {
		window.focus();
		act();
	}
	function choose(act: () => void): void {
		chosen = act;
		close();
	}
	/** Open or close it by the key, whatever has the focus: taken before the page's own keys, and left alone while another
	 *  dialog holds the page or the window the key was pressed in, where it opens. It acts on the page, wherever it is. */
	function onkeydown(e: KeyboardEvent): void {
		if (!asksForPalette(e)) return;
		const holds = (where: Document): boolean =>
			where.querySelector(
				'[role="dialog"][data-state="open"][aria-modal="true"], [role="alertdialog"][data-state="open"]',
			) !== null;
		if (!palette.open && (holds(document) || holds(e.view?.document ?? document))) return;
		e.preventDefault();
		e.stopPropagation();
		const asked = e.view?.document ?? document;
		if (palette.open && asked === palette.in) close();
		else palette.show(asked);
	}
	hearKeysInPopouts(onkeydown, { capture: true });
	palette.closeWithItsWindow();
	/** A row that acts on its page (a dataset's panel) runs its act; any other is a link. */
	function pick(leaf: PageNavLeaf): void {
		close();
		doInPage(() => leaf.onselect?.());
	}
</script>

<svelte:window onkeydowncapture={onkeydown} />

{#snippet row({ icon: Icon, title, about, unavailable }: PageNavLeaf)}
	<Icon class="text-muted-foreground size-4" aria-hidden="true" />
	<span class="shrink-0">{title}</span>
	<span class="text-muted-foreground ms-auto truncate text-xs">{unavailable ?? about}</span>
{/snippet}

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

<BitsConfig defaultPortalTo={palette.in.body}>
	<Command.Dialog
		bind:open={palette.open}
		onOpenChange={(next) => {
			if (!next) term = '';
		}}
		label="Go to"
		description="Type the name of a dataset, a project or a screen to go there, or of something this page can do."
		noun={{ one: 'place', other: 'places' }}
		shouldFilter={false}
		class="sm:max-w-2xl"
	>
		<Command.Input
			bind:value={term}
			placeholder="Go to a dataset or a project, or do something here…"
			hint="Esc"
		/>
		<Command.List class="max-h-[24rem]">
			{#if pageNav.rows && rows.length > 0}
				<Command.Group heading={pageNav.rows.label}>
					{#each rows as leaf (leaf.key ?? leaf.title)}
						{#if leaf.unavailable !== undefined || leaf.onselect}
							<Command.Item
								value={leaf.key ?? leaf.title}
								disabled={leaf.unavailable !== undefined}
								onSelect={() => pick(leaf)}
							>
								{@render row(leaf)}
							</Command.Item>
						{:else}
							<Command.LinkItem value={leaf.key ?? leaf.title} href={leaf.href} onSelect={close}>
								{@render row(leaf)}
							</Command.LinkItem>
						{/if}
					{/each}
				</Command.Group>
			{/if}
			{#if acts.length > 0}
				<Command.Group heading="On this page">
					{#each acts as { act } (act.key)}
						<Command.Item
							value="act {act.key}"
							disabled={act.unavailable !== undefined}
							onSelect={() => choose(() => doInPage(act.run))}
						>
							<act.icon class="text-muted-foreground size-4" aria-hidden="true" />
							<span class="shrink-0">{act.title}</span>
							<span class="ms-auto flex min-w-0 items-center gap-3">
								{#if act.unavailable !== undefined}
									<span class="text-muted-foreground truncate text-xs">{act.unavailable}</span>
								{/if}
								{#if act.shortcut}<Keycaps shortcut={act.shortcut} />{/if}
							</span>
						</Command.Item>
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
					: 'No place, and nothing this page does, is called that.'}</Command.Empty
			>
		{/if}
		<!-- What the keys do, and the way to the sheet of every shortcut. -->
		<div
			class="border-border text-muted-foreground flex items-center gap-4 border-t px-3 py-1.5 text-xs"
			{@attach whenGone}
		>
			<span aria-hidden="true"><Kbd>↑ ↓</Kbd> move</span>
			<span aria-hidden="true"><Kbd>Enter</Kbd> choose</span>
			<Button variant="ghost" size="xs" class="ms-auto" onclick={openSheet}>
				Keyboard shortcuts <Keycaps shortcut={EVERYWHERE.sheet} />
			</Button>
		</div>
	</Command.Dialog>
</BitsConfig>
