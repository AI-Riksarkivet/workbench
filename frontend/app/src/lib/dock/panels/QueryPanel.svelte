<script lang="ts">
	/**
	 * A question no other panel offers, asked of the dataset in read-only SQL over its tables or in Cypher over the graph its
	 * description states (the glossary's Query): the query being written, beside what it may name, with the values it waits
	 * for; Run and Cancel, with how long it has run; and under it what it answered, as rows or as the graph they name. The
	 * viewer runs it as the reader and within bounds, and names the one that strikes (`viewer.services.queries`). What is
	 * written and shown is kept in `#lib/query/query.svelte.ts` across the dock remounting the panel; what was run, in the
	 * browser, and what was saved by name, in the dataset's views.
	 */
	import { tick, type ComponentProps } from 'svelte';
	import type { Attachment } from 'svelte/attachments';
	import { on } from 'svelte/events';
	import {
		ChevronLeft,
		ChevronRight,
		CircleStop,
		Download,
		LayoutTemplate,
		List,
		Play,
		ScatterChart,
		Table2,
		Waypoints,
	} from '@lucide/svelte';
	import { Button, buttonVariants } from '@ui-kit/core/button';
	import * as CodeBlock from '@ui-kit/core/code-block';
	import * as DropdownMenu from '@ui-kit/core/dropdown-menu';
	import { GatedAction } from '@ui-kit/core/gated-action';
	import { Kbd } from '@ui-kit/core/kbd';
	import * as Popover from '@ui-kit/core/popover';
	import { Spinner } from '@ui-kit/core/spinner';
	import { QUERY_ROWS, QUERY_SECONDS, type Asked, type Language } from '#lib/api/query.api.ts';
	import { observeSize } from '@ui-kit/core/element-size';
	import DownloadCsv from '#lib/dock/DownloadCsv.svelte';
	import FitItem from '#lib/dock/FitItem.svelte';
	import { FitState } from '#lib/dock/fit.svelte.ts';
	import FitTip from '#lib/dock/FitTip.svelte';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import { bothCuts, type FooterFields } from '#lib/dock/panel-footer.ts';
	import type { DockViews } from '#lib/dock/views.svelte.ts';
	import { download } from '#lib/csv.ts';
	import { drawnWords, unshownCut } from '#lib/graph/graph-footer.ts';
	import { afterClosing } from '#lib/query/after-closing.ts';
	import { drawnFooter, rowsFooter } from '#lib/query/answer-words.ts';
	import { namesItems, showItems } from '#lib/query/on-map.ts';
	import { chipFocus } from '#lib/explore/filters/chip-focus.svelte.ts';
	import { dockControl } from '#lib/dock/dock-control.svelte.ts';
	import type { DatasetView } from '@workbench/explorer-api/descriptor';
	import { answers } from '#lib/query/drawing.svelte.ts';
	import NameList from '#lib/query/NameList.svelte';
	import Parameters from '#lib/query/Parameters.svelte';
	import PastQueries from '#lib/query/PastQueries.svelte';
	import { consoles, QUERY_KEYS } from '#lib/query/query.svelte.ts';
	import QueryAnswer from '#lib/query/QueryAnswer.svelte';
	import QueryEditor from '#lib/query/QueryEditor.svelte';
	import SavedQueries from '#lib/query/SavedQueries.svelte';
	import { resultCsv } from '#lib/query/result-csv.ts';
	import { LANGUAGES } from '#lib/query/words.ts';
	import { pageActions } from '#lib/shell/page-actions.svelte.ts';
	import { ariaKeys, keyText, pressed } from '@workbench/keys';
	import { shortcuts } from '#lib/shell/shortcuts.svelte.ts';

	/** `views`: the dataset's saved views, which hold queries by name; `view`: its description, where it has one. */
	let { views, view }: { views: DockViews; view: DatasetView | null } = $props();

	/** The width from which what a query may name is listed beside the editor; under it, in the toolbar's popover. */
	const BESIDE = 640;
	/** What that list is called, in each language. */
	const NAMES = {
		sql: { word: 'Tables', all: 'Tables and columns' },
		cypher: { word: 'Names', all: 'Nodes, relationships and columns' },
	};

	const id = $props.id();
	const fit = new FitState();
	let editor = $state<ReturnType<typeof QueryEditor> | null>(null);
	let values = $state<ReturnType<typeof Parameters> | null>(null);
	let runButton = $state<HTMLElement | null>(null);
	let width = $state(0);
	const beside = $derived(width >= BESIDE);

	const q = $derived(consoles.current);
	const running = $derived(q.running);
	const answered = $derived(q.outcome?.is === 'answered' ? q.outcome : null);
	const page = $derived(answered?.page ?? null);
	/** The answer is shown as the graph it names, which there is one of. */
	const drawn = $derived(page !== null && q.drawn);
	/** Whether the answer names items of the dataset's that its map can light. */
	const mappable = $derived(page !== null && page.total > 0 && namesItems(view, page.columns));
	const paged = $derived(!drawn && page !== null && (page.total > page.limit || page.offset > 0));
	const refused = $derived(q.outcome?.is === 'failed' && !q.edited ? q.outcome.failure.at : null);

	// A running query's time moves: the clock ticks while one runs, and stands still otherwise.
	let now = $state(performance.now());
	$effect(() => {
		if (running === null) return;
		now = performance.now();
		const timer = setInterval(() => (now = performance.now()), 100);
		return () => clearInterval(timer);
	});
	const elapsed = $derived(
		running === null ? '' : `${(Math.max(0, now - running.since) / 1000).toFixed(1)} s`,
	);

	/** The value the reader was asked for as they ran a query that waits for it. */
	let wanting = $state<string | null>(null);
	/** That value while it is the one missing, and the id of what says so. */
	const lacks = $derived(
		wanting !== null && q.lacking?.name === wanting ? { name: wanting, says: `lacks-${id}` } : null,
	);
	/** Run what is written; where it waits for a value, that value's field takes the focus instead. */
	function run(): void {
		wanting = q.running === null ? (q.lacking?.name ?? null) : null;
		if (wanting === null) void q.run();
		else values?.focus(wanting);
	}
	/** Its key runs the query from the editor and from its values, each of which has an Enter of its own: it is taken first. */
	const runKey: Attachment<HTMLElement> = (node) =>
		on(
			node,
			'keydown',
			(event) => {
				if (!pressed(event, QUERY_KEYS.run)) return;
				event.preventDefault();
				event.stopPropagation();
				run();
			},
			{ capture: true },
		);

	/** Write a query that was asked before, with the values it was asked with. */
	function take({ language, text, parameters }: Asked): void {
		consoles.language = language;
		q.giveAll(parameters);
		editor?.write(text);
	}
	function runAgain(asked: Asked): void {
		take(asked);
		run();
	}
	const examples = afterClosing();
	type Insert = ComponentProps<typeof NameList>['oninsert'];
	const insert: Insert = (...name) => editor?.insert(...name);
	/** What a query may name, where that is a popover: whether it is open, and a name pressed in it. */
	let naming = $state(false);
	const { choose, onCloseAutoFocus } = afterClosing();
	const insertOnceClosed: Insert = (...name) => {
		choose(() => insert(...name));
		naming = false;
	};

	/** Show the answer as the graph it names, or as its rows. */
	function show(asGraph: boolean): void {
		answers.drawn = asGraph;
		if (asGraph) void q.draw();
	}

	/** Light the items the answer names on the map, which comes in front, the focus of the button `from` on their chip. */
	function showOnMap(from: HTMLElement): void {
		if (answered === null) return;
		chipFocus.asked = { panel: 'atlas', made: 'other', from };
		void showItems(q.dataset, answered.asked, answered.page.answer);
		dockControl.reveal('atlas');
	}

	/** Cancel goes with the query it cancels, however that ended, and the browser takes the focus off what it removes:
	 *  Run takes it up. */
	function handFocusToRun(): void {
		if (q.running === null) void tick().then(() => runButton?.focus());
	}

	$effect(() => shortcuts.offer(() => [{ heading: 'Query', items: Object.values(QUERY_KEYS) }]));
	$effect(() =>
		pageActions.offer(() => [
			{
				key: 'query-csv',
				title: 'Download the query’s rows as CSV',
				icon: Download,
				unavailable: page === null || page.rows.length === 0 ? 'no row is listed' : undefined,
				run: () => {
					const { name, text } = csv();
					download(document, name, text);
				},
			},
		]),
	);
	function csv(): { name: string; text: string } {
		if (page === null) throw new Error('no page is listed');
		return resultCsv(page, q.dataset);
	}

	const footer = $derived.by((): FooterFields => {
		if (page === null || answered === null) return { shown: null };
		const settling = running !== null || q.drawing.reading;
		if (!drawn) return { ...rowsFooter(page), ms: answered.ms, settling };
		const { answer, steps, ms } = q.drawing;
		if (answer === null) return { shown: null };
		const said = drawnFooter(
			answer,
			page,
			drawnWords(steps.shown.nodes.length, steps.relationships),
		);
		const cut = bothCuts(said.cut, unshownCut(steps.unshown));
		return { ...said, cut, ms: answered.ms + ms, settling };
	});
</script>

{#snippet asked(language: Language, why: string | null)}
	<GatedAction allowed={why === null} action="Ask in {LANGUAGES[language]}" reason={why ?? ''}>
		<Button
			variant={consoles.language === language ? 'secondary' : 'ghost'}
			size="xs"
			aria-pressed={consoles.language === language}
			onclick={() => (consoles.language = language)}>{LANGUAGES[language]}</Button
		>
	</GatedAction>
{/snippet}

{#snippet scope()}
	<div class="flex items-center gap-0.5" role="group" aria-label="Language">
		{@render asked('sql', null)}
		{@render asked('cypher', consoles.noGraph)}
	</div>
{/snippet}

{#snippet as(graph: boolean, word: string, tip: string, why: string | null)}
	<GatedAction allowed={why === null} action="Draw the answer" reason={why ?? ''}>
		<FitTip {tip} off={why !== null}>
			{#snippet control(props)}
				<Button
					{...props}
					variant={q.drawn === graph ? 'secondary' : 'ghost'}
					size="xs"
					aria-label={word}
					aria-pressed={q.drawn === graph}
					onclick={() => show(graph)}
				>
					{#if graph}<Waypoints />{:else}<Table2 />{/if}<span data-fit-word>{word}</span>
				</Button>
			{/snippet}
		</FitTip>
	</GatedAction>
{/snippet}

{#snippet either()}
	<div class="flex items-center gap-0.5" role="group" aria-label="Show the answer as">
		{@render as(false, 'Table', 'The answer’s rows', null)}
		{@render as(true, 'Graph', 'The graph the answer names', q.undrawable)}
	</div>
{/snippet}

{#snippet modes()}
	<FitItem id="query-examples" steps="icon:2">
		<DropdownMenu.Root>
			<FitTip tip="Examples made of this dataset’s own names">
				{#snippet control(props)}
					<DropdownMenu.Trigger
						{...props}
						class={buttonVariants({ variant: 'ghost', size: 'xs' })}
						aria-label="Examples"
					>
						<LayoutTemplate /><span data-fit-word>Examples</span>
					</DropdownMenu.Trigger>
				{/snippet}
			</FitTip>
			<DropdownMenu.Content align="start" class="w-80" onCloseAutoFocus={examples.onCloseAutoFocus}>
				<DropdownMenu.Label class="text-muted-foreground text-xs"
					>Made of this dataset’s {q.language === 'sql' ? 'tables' : 'graph'}</DropdownMenu.Label
				>
				{#each consoles.examplesIn(q.language) as { title, about, text } (title)}
					<DropdownMenu.Item
						class="flex-col items-start gap-0 text-xs"
						onSelect={() => examples.choose(() => editor?.write(text))}
					>
						{title}
						{#if about}<span class="text-muted-foreground">{about}</span>{/if}
					</DropdownMenu.Item>
				{/each}
			</DropdownMenu.Content>
		</DropdownMenu.Root>
	</FitItem>
	<FitItem id="query-saved" steps="icon:2">
		<SavedQueries {views} ontake={take} onrun={runAgain} />
	</FitItem>
	<FitItem id="query-history" steps="icon:3">
		<PastQueries ontake={take} onrun={runAgain} />
	</FitItem>
	{#if q.language === 'cypher'}
		<FitItem id="query-shown" steps="icon:1,more:4">{@render either()}</FitItem>
	{/if}
	<FitItem id="query-names" steps="icon:1">
		<FitTip tip={NAMES[q.language].all}>
			{#snippet control(props)}
				{#if beside}
					<Button
						{...props}
						variant={consoles.listing ? 'secondary' : 'ghost'}
						size="xs"
						aria-label={NAMES[q.language].word}
						aria-pressed={consoles.listing}
						onclick={() => (consoles.listing = !consoles.listing)}
					>
						<List /><span data-fit-word>{NAMES[q.language].word}</span>
					</Button>
				{:else}
					<Popover.Root bind:open={naming}>
						<Popover.Trigger
							{...props}
							class={buttonVariants({ variant: 'ghost', size: 'xs' })}
							aria-label={NAMES[q.language].word}
						>
							<List /><span data-fit-word>{NAMES[q.language].word}</span>
						</Popover.Trigger>
						<Popover.Content
							align="end"
							class="max-h-96 w-72 overflow-y-auto p-0"
							role="dialog"
							aria-label={NAMES[q.language].all}
							{onCloseAutoFocus}
						>
							<NameList held={q.held} oninsert={insertOnceClosed} />
						</Popover.Content>
					</Popover.Root>
				{/if}
			{/snippet}
		</FitTip>
	</FitItem>
{/snippet}

{#snippet more()}
	{#if fit.stage('query-shown') >= 2}<div class="px-1 py-1">{@render either()}</div>{/if}
	<DownloadCsv count={page?.rows.length ?? 0} file={csv} />
	<PanelHelp
		title="How to ask a query"
		items={[
			'SQL asks this dataset’s tables, Cypher the graph its description states. Nothing either says can change them.',
			`A query runs as you, for at most ${QUERY_SECONDS} seconds, and answers at most ${QUERY_ROWS.toLocaleString()} rows.`,
			'What may be written next is listed as you type; press a name in the list beside the editor to put it in the query.',
			'Write $name for a value of your own, which is then asked for under the query.',
			'An answer in Cypher that names nodes is drawn, and its rows are listed in the Results panel. Return a node or a relationship itself to have it drawn: RETURN a, or RETURN r, and not only a.name.',
			...(view !== null && view.atlasSpaces.length > 0
				? [
						`An answer that holds ${new Intl.ListFormat('en').format(view.keyFields)} names items of this dataset: Show on map lights every one of them on the Atlas and lists them in Results.`,
					]
				: []),
			'With no ORDER BY the rows stand in the order of their columns.',
			'Columns that hold pictures, sound or film cannot be asked for.',
			'A query saved by name is kept in one of this dataset’s views. The view’s link holds the queries it had when it was shared: share it again for one saved since.',
			'What you run is kept in this browser, without its rows. It is in no link.',
		]}
	/>
{/snippet}

{#snippet turn(name: string, Icon: typeof ChevronLeft, offset: number | null)}
	<!-- Said to be off, and not disabled: a disabled button lets go of the focus, and it is off as each page is read. -->
	<Button
		variant="ghost"
		size="icon-xs"
		aria-label={name}
		aria-disabled={offset === null || running !== null}
		onclick={() => offset !== null && void q.turn(offset)}><Icon /></Button
	>
{/snippet}

{#snippet controls()}
	{#if page}
		{@const { offset, limit, rows, total } = page}
		<nav class="flex items-center gap-0.5" aria-label="Pages of the answer">
			{@render turn(
				'Previous page',
				ChevronLeft,
				offset === 0 ? null : Math.max(0, offset - limit),
			)}
			{@render turn(
				'Next page',
				ChevronRight,
				offset + rows.length >= total ? null : offset + limit,
			)}
		</nav>
	{/if}
{/snippet}

{#snippet onMap()}
	<Button
		variant="ghost"
		size="xs"
		aria-label="Show on map"
		onclick={(event) => showOnMap(event.currentTarget)}
	>
		<ScatterChart /><span data-fit-long>Show on map</span><span data-fit-short>Map</span>
	</Button>
{/snippet}

{#snippet action()}
	<Button
		variant="ghost"
		size="xs"
		aria-label="List the answer’s rows"
		onclick={() => q.drawing.showRows()}
	>
		<List /><span data-fit-long>List the answer’s rows</span><span data-fit-short>Rows</span>
	</Button>
{/snippet}

<PanelFrame
	{fit}
	name="Query"
	{scope}
	{modes}
	{more}
	{footer}
	controls={paged ? controls : undefined}
	action={drawn
		? q.drawing.answer !== null && !q.drawing.rowsShown
			? action
			: undefined
		: mappable
			? onMap
			: undefined}
>
	<div class="flex h-full min-h-0" {@attach observeSize((w) => (width = w))}>
		<div class="flex min-w-0 flex-1 flex-col">
			<!-- What is written stands on a ground of its own, which tells it from the answer under it without a line. -->
			<div class="shrink-0" {@attach runKey}>
				<CodeBlock.Root
					class="has-[.cm-content:focus-visible]:inset-ring-primary rounded-none has-[.cm-content:focus-visible]:inset-ring"
				>
					<QueryEditor bind:this={editor} {q} {refused} describedby="bounds-{id}" />
					{#if q.waits.length > 0}
						<Parameters bind:this={values} {q} refused={lacks} onrun={run} />
					{/if}
					<CodeBlock.Footer class="h-10 py-1.5">
						<Button
							bind:ref={runButton}
							size="xs"
							aria-disabled={running !== null || q.text.trim() === ''}
							aria-keyshortcuts={ariaKeys(QUERY_KEYS.run)}
							onclick={run}
						>
							<Play /> Run
						</Button>
						{#if running !== null}
							<Button
								variant="secondary"
								size="xs"
								onclick={() => q.cancel()}
								onblur={handFocusToRun}
							>
								<CircleStop /> Cancel
							</Button>
							<Spinner size="sm" label="Running the query" />
							<span
								class="text-foreground shrink-0 whitespace-nowrap tabular-nums"
								data-testid="query-elapsed">{elapsed}</span
							>
						{:else}
							<Kbd>{keyText(QUERY_KEYS.run)}</Kbd>
						{/if}
						{#if lacks !== null}
							<!-- Beside Run, which it must not move: a press on Run gives a name typed whole, and so takes this away. -->
							<span id={lacks.says} class="text-destructive-ink truncate" role="alert"
								>Give ${lacks.name} a value first.</span
							>
						{/if}
						<span id="bounds-{id}" class="ml-auto truncate"
							>Read-only · at most {QUERY_SECONDS} s and {QUERY_ROWS.toLocaleString()} rows</span
						>
						<CodeBlock.CopyButton value={q.text} label="the query" />
					</CodeBlock.Footer>
				</CodeBlock.Root>
			</div>
			<div class="cut-lines min-h-0 flex-1 overflow-auto">
				<QueryAnswer {q} onplace={(at) => editor?.select(at)} />
			</div>
		</div>
		{#if beside && consoles.listing}
			<aside
				class="border-border bg-card/40 w-60 shrink-0 overflow-y-auto border-l"
				aria-label={NAMES[q.language].all}
			>
				<NameList held={q.held} oninsert={insert} />
			</aside>
		{/if}
	</div>
</PanelFrame>
