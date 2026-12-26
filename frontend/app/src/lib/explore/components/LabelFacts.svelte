<script lang="ts">
	/**
	 * What a published label says: its class, its time, the words it is of (with the spans marked in them), its fields,
	 * who accepted it and when, and the project and publish it is from. The card beside the pointer and the opened entry
	 * of the list say it alike.
	 */
	import { ClassMark } from '@ui-kit/core/class-mark';
	import { formatDateTime } from '#lib/dates.ts';
	import {
		acceptedOf,
		classesOver,
		fieldsOf,
		marksOn,
		nameOf,
		publishName,
		timeText,
		wordsOf,
		type DrawnLabels,
		type ListedLabel,
	} from '#lib/explore/drawn-labels.ts';
	import { shortPrincipal } from '#lib/identity/subject.ts';
	import MarkedText from '#lib/labels/MarkedText.svelte';
	import { UNCLASSED } from '#lib/labels/strip-lanes.ts';

	let {
		drawn,
		label,
		named = true,
	}: {
		drawn: DrawnLabels;
		label: Pick<ListedLabel, 'row' | 'track'>;
		/** Whether to say the class and the time: the list's entry has said them. */
		named?: boolean;
	} = $props();

	const row = $derived(label.row);
	const colourOf = (name: string): string => drawn.colours.get(name) ?? UNCLASSED;
	const over = $derived(classesOver(drawn, row));
	const time = $derived(timeText(drawn, label));
	const words = $derived(wordsOf(drawn, row));
	const line = $derived(drawn.lines.find((one) => one.index === row.index) ?? null);
	const marks = $derived(line ? marksOn(drawn, line) : []);
	const accepted = $derived(acceptedOf(drawn, row));
	const published = $derived(drawn.publish.published_at);
</script>

<div class="flex min-w-0 flex-col gap-1.5" data-testid="label-facts">
	{#if named}
		<p class="flex min-w-0 items-center gap-1.5 text-sm">
			<ClassMark colour={row.label ? colourOf(row.label) : undefined} />
			<span class="truncate">{nameOf(row)}</span>
			{#if time}
				<span class="text-muted-foreground ml-auto shrink-0 text-xs tabular-nums">{time}</span>
			{/if}
		</p>
	{/if}
	{#if over}
		<p class="text-muted-foreground" data-testid="label-path">In {over}</p>
	{/if}
	{#if line && marks.length > 0}
		<MarkedText
			text={line.text}
			{marks}
			colour={colourOf}
			class="max-h-40 overflow-y-auto [&_[data-offset]]:cursor-text"
		/>
	{:else if words}
		<p class="line-clamp-4 [overflow-wrap:anywhere]">{words}</p>
	{/if}
	{#each fieldsOf(row) as [name, value] (name)}
		<p class="flex gap-1.5">
			<span class="text-muted-foreground shrink-0">{name}</span>
			<span class="min-w-0 [overflow-wrap:anywhere]">{value}</span>
		</p>
	{/each}
	<p class="text-muted-foreground">
		{#if accepted.byModel}
			Accepted from a model, with no person’s review{accepted.at ? `, ${accepted.at}` : ''}
		{:else if accepted.by}
			Accepted by <span title={accepted.by}>{shortPrincipal(accepted.by)}</span>{accepted.at
				? `, ${accepted.at}`
				: ''}
		{:else}
			Accepted{accepted.at ? ` ${accepted.at}` : ''}
		{/if}
	</p>
	<p class="text-muted-foreground">
		{publishName(drawn.publish)}{published ? `, published ${formatDateTime(published)}` : ''}
	</p>
</div>
