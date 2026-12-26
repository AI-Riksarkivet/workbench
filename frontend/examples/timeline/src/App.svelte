<script lang="ts">
	/** One recording, its marks beside it as a list, drawn and changed on the time line. The marks are this page's: a
	 *  reload starts afresh. */
	import { EditableTimeline, type MarkTime } from '@workbench/timeline/edit';
	import { Button } from '@ui-kit/core/button';
	import { COLOURS, MORNING, SAMPLES, soundOf, tableOf, type Mark } from './harbour.ts';
	import MarkList from './MarkList.svelte';

	const KINDS = ['Bell', 'Gull', 'Horn', 'Cue'];

	/** The kind a drag draws, or null: then a press moves the playhead. A cue is a moment, the others last. */
	let kind = $state<string | null>(null);
	let marks = $state.raw<readonly Mark[]>(MORNING);
	let selected = $state<number | null>(null);
	let line = $state<ReturnType<typeof EditableTimeline> | null>(null);
	const table = $derived(tableOf(marks));

	function draw(at: MarkTime): void {
		if (kind === null) return;
		const name = `${kind} ${marks.filter((mark) => mark.kind === kind).length + 1}`;
		marks = [...marks, { kind, name, ...at }];
		selected = marks.length - 1;
		kind = null;
	}

	function change(row: number, { start, end }: MarkTime): void {
		marks = marks.map((mark, i) => (i === row ? { ...mark, start, end } : mark));
	}

	function remove(): void {
		marks = marks.filter((_, i) => i !== selected);
		selected = null;
	}

	function select(row: number | null): void {
		selected = row;
		const mark = row === null ? undefined : marks[row];
		if (mark) line?.seek(mark.start);
	}
</script>

<main class="bg-background text-foreground flex h-dvh flex-col text-sm">
	<header class="flex h-12 shrink-0 items-center gap-4 px-4">
		<h1 class="font-medium">The harbour in the morning</h1>
		<div class="flex items-center gap-1" role="group" aria-label="Draw">
			{#each KINDS as one (one)}
				<Button
					variant="ghost"
					size="sm"
					class="aria-pressed:bg-muted"
					aria-pressed={kind === one}
					onclick={() => (kind = kind === one ? null : one)}
				>
					<span class="size-2 rounded-full" style:background={COLOURS.get(one)}></span>
					Mark a {one.toLowerCase()}
				</Button>
			{/each}
		</div>
		<nav class="text-muted-foreground ml-auto flex gap-4 text-xs">
			<a class="hover:text-foreground" href="/look.html">Only look</a>
			<a class="hover:text-foreground" href="/film.html">A film</a>
		</nav>
	</header>
	<div class="flex min-h-0 flex-1 flex-col gap-4 px-4 pb-4">
		<section class="bg-card border-border rounded-lg border p-2" aria-label="Recording">
			<EditableTimeline
				bind:this={line}
				src="/morning.flac"
				base={SAMPLES}
				{...soundOf('morning')}
				marks={table}
				colours={COLOURS}
				lanes={kind === null ? [] : [kind]}
				draw={kind === null ? null : kind === 'Cue' ? 'moment' : 'stretch'}
				{selected}
				ondraw={draw}
				onchange={change}
				onselect={(row) => (selected = row)}
				onremove={remove}
			/>
		</section>
		<aside class="flex w-96 flex-col items-start gap-2" aria-label="The marks">
			<div class="w-full">
				<MarkList {marks} base={SAMPLES} {selected} onselect={select} />
			</div>
			{#if selected !== null}
				<Button variant="outline" size="sm" onclick={remove}>
					Remove {marks[selected]?.name}
				</Button>
			{/if}
		</aside>
	</div>
</main>
