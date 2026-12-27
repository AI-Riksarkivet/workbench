<script lang="ts">
	/**
	 * The query being written, in CodeMirror (`./code-editor.ts`), which is loaded when the first is: until it is there the
	 * query stands as text in its place, and where it cannot be loaded that is said, with a way to try again, and the query
	 * is run as it stands. What a
	 * console's query was like to edit (its caret, its undo) is there again when its editor is, in another window or after the
	 * other language's.
	 */
	import { RotateCw } from '@lucide/svelte';
	import { updated } from '$app/state';
	import { Button } from '@ui-kit/core/button';
	import type { Attachment } from 'svelte/attachments';
	import type { QueryPlace } from '#lib/api/query.api.ts';
	import { ariaKeys } from '@workbench/keys';
	import type { CodeEditor } from './code-editor.ts';
	import { QUERY_KEYS, type QueryConsole } from './query.svelte.ts';
	import { LANGUAGES } from './words.ts';

	let {
		q,
		refused,
		describedby,
	}: {
		q: QueryConsole;
		/** The place the last refusal points at, while the text is the one refused. */
		refused: QueryPlace | null;
		describedby: string;
	} = $props();

	const EMPTY = { sql: 'SELECT … FROM …', cypher: 'MATCH … RETURN …' };

	/** The editor on the page, and the console whose query it holds. */
	let held = $state.raw<{ of: QueryConsole; editor: CodeEditor } | null>(null);
	const editor = $derived(held?.of === q ? held.editor : null);
	let unloaded = $state(false);
	/** How often the editor was asked for by hand: each asks for it afresh. */
	let tries = $state(0);
	/** Whether the editor being loaded is to have the focus. */
	let wanted = false;

	const edited: Attachment<HTMLElement> = (node) => {
		const mine = q;
		void tries;
		let made: CodeEditor | null = null;
		let gone = false;
		import('./code-editor.ts').then(
			({ CodeEditor }) => {
				if (gone) return;
				made = new CodeEditor(node, {
					language: mine.language,
					text: mine.text,
					kept: mine.editing,
					held: () => mine.held,
					attributes: {
						'aria-label': LANGUAGES[mine.language],
						'aria-describedby': describedby,
						'aria-keyshortcuts': ariaKeys(QUERY_KEYS.run),
					},
					placeholder: EMPTY[mine.language],
					names: QUERY_KEYS.names,
					onwrite: (text) => (mine.text = text),
				});
				held = { of: mine, editor: made };
				if (wanted) made.focus();
				wanted = false;
			},
			() => (unloaded = true),
		);
		return () => {
			gone = true;
			if (made !== null) mine.editing = made.close();
		};
	};
	$effect(() => editor?.show(q.text));
	$effect(() => editor?.refuse(refused));
	// What it answers stands where the list of completions would.
	$effect(() => {
		if (q.running !== null) editor?.rest();
	});

	/** Write `text` in place of the query, as an edit its undo takes back, and give the editor the focus. */
	export function write(text: string): void {
		q.replaced();
		if (editor === null) {
			q.text = text;
			wanted = true;
		} else editor.write(text);
	}
	export const insert = (...put: Parameters<CodeEditor['insert']>): void => editor?.insert(...put);
	export const select = (at: QueryPlace): void => editor?.select(at);
</script>

<div class="relative">
	<div class="min-h-28" {@attach edited}></div>
	{#if editor === null}
		<pre
			class="absolute inset-0 overflow-hidden py-1.5 pr-3 pl-12 font-mono text-xs leading-relaxed whitespace-pre-wrap">{q.text}</pre>
	{/if}
</div>
{#if unloaded}
	<p class="border-border flex items-center gap-2 border-t px-3 py-1.5 text-xs" role="alert">
		<span class="text-destructive-ink"
			>The editor could not be loaded{updated.current
				? ': the workbench has been updated since this page was opened'
				: ''}.</span
		>
		<!-- A file of an earlier release is gone for good: only the page loaded again has an editor. -->
		<Button
			variant="secondary"
			size="xs"
			class="ml-auto"
			onclick={() => {
				if (updated.current) return location.reload();
				unloaded = false;
				tries++;
			}}
		>
			<RotateCw />
			{updated.current ? 'Reload the page' : 'Try again'}
		</Button>
	</p>
{/if}
