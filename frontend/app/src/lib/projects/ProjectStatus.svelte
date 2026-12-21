<script lang="ts">
	/**
	 * What a project's pages say at their foot, in the shell's status bar (`#lib/shell/status-bar.svelte.ts`): the
	 * project's state, once read, and whether its live updates are connected (`#lib/shell/live-status.svelte`), and on a
	 * task's labeling canvas, first, the canvas's last outcome. Renders nothing in place: its segments are the bar's,
	 * drawn by the shell from the values handed over.
	 */
	import type { ProjectState } from '#lib/api/projects.types.ts';
	import type { LiveStatus } from '#lib/api/live.svelte.ts';
	import LiveStatusSegment from '#lib/shell/live-status.svelte';
	import StatusSegment from '#lib/shell/status-segment.svelte';
	import type { StatusMarkTone } from '@ui-kit/core/status-mark';
	import type { CanvasSaid } from '#lib/canvas/controller.svelte.ts';
	import { statusBar } from '#lib/shell/status-bar.svelte.ts';
	import { PROJECT_STATE_STATUS } from './presentation.ts';

	let {
		project,
		live,
		canvas = null,
	}: {
		/** The project's state, once read. */
		project: ProjectState | null;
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
	{#if said.canvas}
		<!-- The canvas's outcomes (a save, a relabel, a refusal, why it is read-only), first in the line, which keeps its
		     one height, so a notice coming or going never moves the canvas above it (the picture would be fitted again). -->
		<span
			class={[
				'flex h-full min-w-0 shrink items-center gap-2 overflow-hidden px-3 whitespace-nowrap',
				said.canvas.notice?.tone === 'error' && 'text-destructive',
			]}
			data-testid="canvas-notice"
		>
			{#if said.canvas.readOnly !== null && said.canvas.notice === null}
				<span data-testid="canvas-read-only">{said.canvas.readOnly}</span>
			{:else}
				<span class="min-w-0 truncate" title={said.canvas.notice?.text}
					>{said.canvas.notice?.text ?? ''}</span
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
{/snippet}
