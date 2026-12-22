<script lang="ts">
	/**
	 * A question no other panel offers, asked of the dataset's tables in read-only SQL (the glossary's Query): the
	 * statement being written, beside the tables and columns it may name; Run and Cancel, with how long it has run; and
	 * under it what it answered, a page at a time, or why it has no answer. The viewer runs it as the reader and within
	 * bounds, and names the one that strikes (`viewer.services.sql_query`). What is written and shown is kept in
	 * `#lib/query/query.svelte.ts` across the dock remounting the panel.
	 */
	import { tick } from 'svelte';
	import {
		CircleStop,
		Download,
		LayoutTemplate,
		ChevronLeft,
		ChevronRight,
		Play,
		SearchX,
		SquareTerminal,
		Table2,
	} from '@lucide/svelte';
	import { Button, buttonVariants } from '@ui-kit/core/button';
	import * as CodeBlock from '@ui-kit/core/code-block';
	import * as DropdownMenu from '@ui-kit/core/dropdown-menu';
	import * as Empty from '@ui-kit/core/empty';
	import { Kbd } from '@ui-kit/core/kbd';
	import * as Popover from '@ui-kit/core/popover';
	import { Spinner } from '@ui-kit/core/spinner';
	import { Textarea } from '@ui-kit/core/textarea';
	import { QUERY_ROWS, QUERY_SECONDS, type SqlPlace } from '#lib/api/query.api.ts';
	import { observeSize } from '#lib/element-size.ts';
	import DownloadCsv from '#lib/dock/DownloadCsv.svelte';
	import FitItem from '#lib/dock/FitItem.svelte';
	import FitTip from '#lib/dock/FitTip.svelte';
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import PanelHelp from '#lib/dock/PanelHelp.svelte';
	import VersionGoneNote from '#lib/dock/VersionGoneNote.svelte';
	import { range, readTime, type FooterFields } from '#lib/dock/panel-footer.ts';
	import { download } from '#lib/csv.ts';
	import { headed } from '#lib/query/failure-words.ts';
	import { QUERY_KEYS, queryConsole as q } from '#lib/query/query.svelte.ts';
	import QueryFailure from '#lib/query/QueryFailure.svelte';
	import { resultCsv } from '#lib/query/result-csv.ts';
	import ResultTable from '#lib/query/ResultTable.svelte';
	import { selectionOf, type Example } from '#lib/query/sql-text.ts';
	import TableList from '#lib/query/TableList.svelte';
	import { pageActions } from '#lib/shell/page-actions.svelte.ts';
	import { ariaKeys, keyText, pressed, shortcuts } from '#lib/shell/shortcuts.svelte.ts';

	/** The width from which the tables are listed beside the editor; under it they are the toolbar's popover. */
	const BESIDE = 640;

	const id = $props.id();
	let editor = $state<HTMLTextAreaElement | null>(null);
	let runButton = $state<HTMLElement | null>(null);
	let width = $state(0);
	const beside = $derived(width >= BESIDE);

	const outcome = $derived(q.outcome);
	const running = $derived(q.running);
	const answered = $derived(outcome?.is === 'answered' ? outcome : null);
	const page = $derived(answered?.page ?? null);
	const paged = $derived(page !== null && (page.total > page.limit || page.offset > 0));
	/** What is written is no longer what was asked. */
	const edited = $derived(outcome !== null && outcome.sql !== q.text);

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

	/** Put `text` where the editor's selection is, as typing it would, so its own undo takes it back. `execCommand` is the
	 *  one way a page has to do that. */
	function type(text: string): void {
		if (editor === null) return;
		editor.focus();
		editor.ownerDocument.execCommand('insertText', false, text);
	}

	/** Put a name at the caret, a space before it where it would run into a word. */
	function insert(name: string): void {
		const before = editor?.value.slice(0, editor.selectionStart) ?? '';
		type(/[\w"]$/.test(before) ? ` ${name}` : name);
	}

	/** The example chosen from the menu, written once the menu has closed and given the focus up. */
	let chosen: Example | null = null;
	function write(event: Event): void {
		if (chosen === null || editor === null) return;
		event.preventDefault();
		editor.focus();
		editor.select();
		type(chosen.sql);
		chosen = null;
	}

	function select(at: SqlPlace): void {
		const place = selectionOf(q.text, at);
		if (place === null || editor === null) return;
		editor.focus();
		editor.setSelectionRange(place.start, place.end);
	}

	function onkeydown(event: KeyboardEvent): void {
		if (!pressed(event, QUERY_KEYS.run)) return;
		event.preventDefault();
		void q.run();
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
		const from = page.total === 0 ? 0 : page.offset + 1;
		return {
			shown: range(
				from,
				page.offset + page.rows.length,
				page.total,
				page.total === 1 ? 'row' : 'rows',
			),
			cut:
				page.cut === null
					? null
					: {
							text: `Cut: ${page.cut.bound}, ${page.cut.value}`,
							detail: `The query answers more: only its first ${page.total.toLocaleString()} rows are kept (${page.cut.bound}: ${page.cut.value}). Narrow it, or group its rows.`,
						},
			notes: [
				...(page.left_out.length > 0
					? [`Left out, since they hold media: ${page.left_out.join(', ')}.`]
					: []),
				...(!page.ordered && page.total > 1
					? [
							page.cut === null
								? 'The query names no order, so its rows stand in the order of their columns.'
								: 'The query names no order, so which rows were kept is the engine’s choice. An ORDER BY decides it.',
						]
					: []),
			],
			ms: answered.ms,
			settling: running !== null,
		};
	});
</script>

{#snippet tableList()}
	<TableList tables={q.tables} oninsert={insert} />
{/snippet}

{#snippet modes()}
	<FitItem id="query-examples" steps="icon:2">
		<DropdownMenu.Root>
			<FitTip tip="Examples made of this dataset’s tables">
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
			<DropdownMenu.Content align="start" class="w-80" onCloseAutoFocus={write}>
				<DropdownMenu.Label class="text-muted-foreground text-xs"
					>Made of this dataset’s tables</DropdownMenu.Label
				>
				{#each q.examples as example (example.title)}
					<DropdownMenu.Item class="text-xs" onSelect={() => (chosen = example)}>
						{example.title}
					</DropdownMenu.Item>
				{/each}
			</DropdownMenu.Content>
		</DropdownMenu.Root>
	</FitItem>
	<FitItem id="query-tables" steps="icon:1">
		<FitTip tip="Tables and columns">
			{#snippet control(props)}
				{#if beside}
					<Button
						{...props}
						variant={q.listing ? 'secondary' : 'ghost'}
						size="xs"
						aria-label="Tables"
						aria-pressed={q.listing}
						onclick={() => (q.listing = !q.listing)}
					>
						<Table2 /><span data-fit-word>Tables</span>
					</Button>
				{:else}
					<Popover.Root>
						<Popover.Trigger
							{...props}
							class={buttonVariants({ variant: 'ghost', size: 'xs' })}
							aria-label="Tables"
						>
							<Table2 /><span data-fit-word>Tables</span>
						</Popover.Trigger>
						<Popover.Content
							align="end"
							class="max-h-96 w-72 overflow-y-auto p-0"
							aria-label="Tables and columns"
						>
							{@render tableList()}
						</Popover.Content>
					</Popover.Root>
				{/if}
			{/snippet}
		</FitTip>
	</FitItem>
{/snippet}

{#snippet more()}
	<DownloadCsv count={page?.rows.length ?? 0} file={csv} />
	<PanelHelp
		title="How to ask a query"
		items={[
			'Write one SELECT over this dataset’s tables. Nothing it says can change them.',
			`It runs as you, for at most ${QUERY_SECONDS} seconds, and answers at most ${QUERY_ROWS.toLocaleString()} rows.`,
			'Press a table or a column to put its name in the query; put a name with capitals in double quotes.',
			'With no ORDER BY the rows stand in the order of their columns.',
			'Columns that hold pictures, sound or film cannot be asked for.',
			'What you write stays while this page is open. It is in no link and is not saved.',
		]}
	/>
{/snippet}

{#snippet controls()}
	{#if page}
		<nav class="flex items-center gap-0.5" aria-label="Pages of the answer">
			<Button
				variant="ghost"
				size="icon-xs"
				aria-label="Previous page"
				disabled={page.offset === 0 || running !== null}
				onclick={() => void q.turn(Math.max(0, page.offset - page.limit))}><ChevronLeft /></Button
			>
			<Button
				variant="ghost"
				size="icon-xs"
				aria-label="Next page"
				disabled={page.offset + page.rows.length >= page.total || running !== null}
				onclick={() => void q.turn(page.offset + page.limit)}><ChevronRight /></Button
			>
		</nav>
	{/if}
{/snippet}

<PanelFrame name="Query" {modes} {more} {footer} controls={paged ? controls : undefined}>
	<div class="flex h-full min-h-0" {@attach observeSize((w) => (width = w))}>
		<div class="flex min-w-0 flex-1 flex-col">
			<div class="border-border shrink-0 border-b">
				<CodeBlock.Root
					class="has-[textarea:focus-visible]:inset-ring-primary rounded-none has-[textarea:focus-visible]:inset-ring-2"
				>
					<CodeBlock.Header>
						<CodeBlock.Title><label for="sql-{id}">SQL</label></CodeBlock.Title>
						<CodeBlock.Actions>
							<CodeBlock.CopyButton value={q.text} label="the query" />
						</CodeBlock.Actions>
					</CodeBlock.Header>
					<Textarea
						bind:ref={editor}
						bind:value={q.text}
						id="sql-{id}"
						class="field-sizing-content max-h-64 min-h-28 resize-none rounded-none border-0 bg-transparent px-3 py-1.5 font-mono text-xs leading-relaxed focus-visible:ring-0 md:text-xs"
						spellcheck={false}
						autocapitalize="off"
						autocomplete="off"
						wrap="off"
						placeholder="SELECT … FROM …"
						aria-describedby="bounds-{id}"
						aria-keyshortcuts={ariaKeys(QUERY_KEYS.run)}
						{onkeydown}
					/>
					<CodeBlock.Footer class="h-10 pb-1.5">
						<Button
							bind:ref={runButton}
							size="xs"
							aria-disabled={running !== null || q.text.trim() === ''}
							aria-keyshortcuts={ariaKeys(QUERY_KEYS.run)}
							onclick={() => void q.run()}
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
							<span class="text-foreground tabular-nums" data-testid="query-elapsed">{elapsed}</span
							>
						{:else}
							<Kbd>{keyText(QUERY_KEYS.run)}</Kbd>
						{/if}
						<span id="bounds-{id}" class="ml-auto truncate"
							>Reads only · {QUERY_SECONDS} s · {QUERY_ROWS.toLocaleString()} rows</span
						>
					</CodeBlock.Footer>
				</CodeBlock.Root>
			</div>

			<div class="min-h-0 flex-1 overflow-auto">
				{#if answered !== null && page !== null}
					{#if edited}
						<div
							class="border-border text-muted-foreground flex min-w-0 items-center gap-2 border-b px-3 py-1.5 text-xs"
						>
							<span class="shrink-0">Answers</span>
							<code class="text-foreground min-w-0 truncate font-mono" title={answered.sql}
								>{answered.sql.replace(/\s+/g, ' ').trim()}</code
							>
						</div>
					{/if}
					{#if q.unturned !== null}
						<div
							class="border-border flex items-center gap-2 border-b px-3 py-1.5 text-xs"
							role="alert"
						>
							<span class="text-destructive-ink shrink-0 font-medium">{headed(q.unturned)}.</span>
							<span class="text-muted-foreground min-w-0 truncate" title={q.unturned.detail}
								>{q.unturned.detail}</span
							>
						</div>
					{/if}
					<ResultTable {page} stale={running !== null} />
					{#if page.total === 0}
						<Empty.Root size="sm" class="py-10">
							<Empty.Header>
								<Empty.Media variant="icon"><SearchX /></Empty.Media>
								<Empty.Title>No row answers this query</Empty.Title>
							</Empty.Header>
						</Empty.Root>
					{/if}
				{:else if running !== null}
					<div class="text-muted-foreground grid h-full place-items-center p-6 text-sm">
						The rows are shown here once it ends
					</div>
				{:else if outcome?.is === 'failed' && outcome.failure.status === 410}
					<VersionGoneNote />
				{:else if outcome?.is === 'failed'}
					<QueryFailure
						sql={outcome.sql}
						failure={outcome.failure}
						onplace={edited ? null : select}
					/>
				{:else}
					<div class="grid h-full place-items-center">
						<Empty.Root size="sm">
							<Empty.Header>
								<Empty.Media variant="icon">
									{#if outcome?.is === 'cancelled'}<CircleStop />{:else}<SquareTerminal />{/if}
								</Empty.Media>
								<Empty.Title>
									{outcome?.is === 'cancelled'
										? `Cancelled after ${readTime(outcome.ms)}`
										: q.outdated
											? 'The tables were read again'
											: 'Ask the tables a question'}
								</Empty.Title>
								<Empty.Description>
									{outcome?.is === 'cancelled'
										? 'The query was stopped, and nothing of it is kept.'
										: q.outdated
											? 'The rows shown were of older versions. Run the query again for the newer ones.'
											: 'The query above is made of this dataset’s own tables: run it as it is, or change it.'}
								</Empty.Description>
							</Empty.Header>
						</Empty.Root>
					</div>
				{/if}
			</div>
		</div>
		{#if beside && q.listing}
			<aside
				class="border-border bg-card/40 w-60 shrink-0 overflow-y-auto border-l"
				aria-label="Tables and columns"
			>
				{@render tableList()}
			</aside>
		{/if}
	</div>
</PanelFrame>
