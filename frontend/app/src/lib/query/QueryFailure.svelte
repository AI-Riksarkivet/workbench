<script lang="ts">
	/**
	 * Why a query has no answer: a few words, the viewer's own sentence, and, where it points at a place in the text, the
	 * lines around it with the place marked, which one press selects in the editor.
	 */
	import { TextCursorInput, TriangleAlert } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import * as CodeBlock from '@ui-kit/core/code-block';
	import type { QueryPlace } from '#lib/api/query.api.ts';
	import { headed, type Failure } from './failure-words.ts';
	import { linesAround } from './sql-text.ts';

	let {
		text,
		failure,
		onplace,
	}: {
		/** The query that failed. */
		text: string;
		failure: Failure;
		/** Select the place in the editor; null where its text is no longer the one that was run. */
		onplace: ((at: QueryPlace) => void) | null;
	} = $props();

	const at = $derived(failure.at);
	const lines = $derived(at === null ? [] : linesAround(text, at));
</script>

<div class="flex max-w-3xl flex-col gap-3 p-4">
	<div class="flex items-start gap-2.5" role="alert">
		<TriangleAlert class="text-destructive-ink mt-0.5 size-4 shrink-0" aria-hidden="true" />
		<div class="min-w-0">
			<p class="text-sm font-medium">{headed(failure)}</p>
			<p class="text-muted-foreground mt-0.5 text-xs [overflow-wrap:anywhere]">{failure.detail}</p>
		</div>
	</div>
	{#if at !== null && lines.length > 0}
		<CodeBlock.Root size="sm">
			<CodeBlock.Header>
				<CodeBlock.Title>Line {at.line}, column {at.column}</CodeBlock.Title>
				{#if onplace !== null}
					<CodeBlock.Actions>
						<Button variant="ghost" size="xs" onclick={() => onplace(at)}>
							<TextCursorInput /> Go to it
						</Button>
					</CodeBlock.Actions>
				{/if}
			</CodeBlock.Header>
			<CodeBlock.Content
				lineNumbers
				startLine={lines[0]?.number ?? 1}
				aria-label="The query around the place"
			>
				{#each lines as line (line.number)}
					<CodeBlock.Line variant={line.marked === null ? 'default' : 'highlighted'}
						>{line.before}{#if line.marked !== null}<mark
								class="text-destructive-ink decoration-destructive bg-transparent font-semibold underline decoration-wavy decoration-1 underline-offset-4"
								>{line.marked || ' '}</mark
							>{line.after}{/if}</CodeBlock.Line
					>
				{/each}
			</CodeBlock.Content>
		</CodeBlock.Root>
	{/if}
</div>
