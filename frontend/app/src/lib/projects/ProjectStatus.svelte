<script lang="ts">
	/**
	 * What a project's pages say at their foot, in the shell's status bar (`#lib/shell/status-bar.svelte.ts`): whether its
	 * live updates are connected (`#lib/shell/live-status.svelte`), and on a task's labeling canvas, first, where its work
	 * stands (unsaved, saving, saved, autosave paused and why) and its last outcome, and the project's state, once read,
	 * which the project's own pages say in their header. Renders nothing in place: its segments are the bar's, drawn by the shell from the values handed over.
	 */
	import type { ProjectState } from '#lib/api/projects.types.ts';
	import type { LiveStatus } from '#lib/api/live.svelte.ts';
	import LiveStatusSegment from '#lib/shell/live-status.svelte';
	import StatusSegment from '#lib/shell/status-segment.svelte';
	import type { StatusMarkTone } from '@ui-kit/core/status-mark';
	import type { CanvasSaid } from '#lib/canvas/controller.svelte.ts';
	import { statusBar } from '#lib/shell/status-bar.svelte.ts';
	import { CircleAlert } from '@lucide/svelte';
	import { PROJECT_STATE_STATUS } from './presentation.ts';

	let {
		project = null,
		live,
		canvas = null,
	}: {
		/** The project's state, once read, on a page that says it nowhere else. */
		project?: ProjectState | null;
		/** Null where the page holds no live feed. */
		live: LiveStatus | null;
		/** What the labeling canvas says, on its page (`CanvasShell`'s `onsaid`). */
		canvas?: CanvasSaid | null;
	} = $props();

	/** Who hands the shell its part: this instance (`#lib/shell/shown.svelte.ts`). */
	const owner = {};

	/** What the bar draws, as plain values (`#lib/shell/shown.svelte.ts`). */
	interface Said {
		project: { text: string; tone: StatusMarkTone } | null;
		live: LiveStatus | null;
		canvas: CanvasSaid | null;
	}

	const said = $derived<Said>({
		project: project === null ? null : PROJECT_STATE_STATUS[project],
		live,
		canvas,
	});

	// A page with nothing to say has no bar: a project not read (refused, or not yet answered), with no live feed and no
	// canvas.
	const says = $derived(
		said.project !== null || (live !== null && live !== 'off') || canvas !== null,
	);
	$effect(() => {
		if (says) return statusBar.show(owner, bar, said);
	});
</script>

{#snippet bar(said: Said)}
	{#if said.canvas?.save}
		<!-- Where the work stands, in words; a save that stopped is an error, said in the destructive colour with a mark, so
		     it is never mistaken for a quiet state. Shown and not read out (an autosave passes through unsaved, saving and
		     saved at every pause): what is read out of it is the line below the bar's segments. -->
		<span
			aria-live="off"
			class={[
				'flex h-full shrink-0 items-center gap-1.5 px-3 whitespace-nowrap',
				said.canvas.save.error && 'text-destructive',
			]}
			data-testid="canvas-save"
			data-tone={said.canvas.save.error ? 'error' : 'quiet'}
		>
			{#if said.canvas.save.error}<CircleAlert class="size-3.5 shrink-0" aria-hidden="true" />{/if}
			<span>{said.canvas.save.text}</span>
		</span>
	{/if}
	{#if said.canvas?.failure}
		<!-- A read of the item that failed, said until it is read again, beside whatever the canvas said last. -->
		<span
			class="text-destructive flex h-full min-w-0 shrink items-center gap-1.5 overflow-hidden px-3 whitespace-nowrap"
			data-testid="canvas-failure"
		>
			<CircleAlert class="size-3.5 shrink-0" aria-hidden="true" />
			<span class="min-w-0 truncate" title={said.canvas.failure}
				>Could not load: {said.canvas.failure}</span
			>
		</span>
	{/if}
	{#if said.canvas && (said.canvas.notice !== null || said.canvas.readOnly !== null)}
		<!-- The canvas's outcomes (a save, a relabel, a refusal, why it is read-only), drawn only while there is one. The
		     line keeps its one height, so a notice coming or going never moves the canvas above it (the picture would be
		     fitted again). -->
		<span
			class={[
				'flex h-full min-w-0 shrink items-center gap-2 overflow-hidden px-3 whitespace-nowrap',
				said.canvas.notice?.tone === 'error' && 'text-destructive',
			]}
			data-testid="canvas-notice"
		>
			{#if said.canvas.notice === null}
				<span data-testid="canvas-read-only">{said.canvas.readOnly}</span>
			{:else}
				{#if said.canvas.notice.tone === 'error'}<CircleAlert
						class="size-3.5 shrink-0"
						aria-hidden="true"
					/>{/if}
				<span class="min-w-0 truncate" title={said.canvas.notice.text}
					>{said.canvas.notice.text}</span
				>
			{/if}
		</span>
	{/if}
	{#if said.project}
		<StatusSegment tone={said.project.tone}>{said.project.text}</StatusSegment>
	{/if}
	{#if said.live}
		<LiveStatusSegment status={said.live} />
	{/if}
	{#if said.canvas}
		<!-- What the bar's polite region reads out of the work's state: a save that stopped, and the first save that lands
		     after one (`announce`). Last, so no visible segment takes a border from it. -->
		<span class="sr-only" data-testid="canvas-announce">{said.canvas.announce ?? ''}</span>
	{/if}
{/snippet}
