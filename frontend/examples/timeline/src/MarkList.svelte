<script lang="ts">
	/** The marks as a list, which is how the keyboard and a screen reader reach them. */
	import { Button } from '@ui-kit/core/button';
	import type { TimeBase } from '@workbench/timeline/time-base';
	import { clock } from './clock.ts';
	import { COLOURS, type Mark } from './harbour.ts';

	let {
		marks,
		base,
		selected,
		pointed = null,
		onselect,
	}: {
		marks: readonly Mark[];
		base: TimeBase;
		selected: number | null;
		pointed?: number | null;
		onselect: (row: number | null) => void;
	} = $props();
</script>

<ul class="flex flex-col gap-0.5" aria-label="Marks">
	{#each marks as { name, kind, start, end }, row (row)}
		<li>
			<Button
				variant="ghost"
				size="sm"
				class={['aria-pressed:bg-muted w-full justify-start', pointed === row && 'bg-muted/50']}
				aria-pressed={selected === row}
				onclick={() => onselect(selected === row ? null : row)}
			>
				<span class="size-2 shrink-0 rounded-full" style:background={COLOURS.get(kind)}></span>
				{name}
				<span class="text-muted-foreground ml-auto text-xs tabular-nums">
					{clock(start, base)}{end === null ? '' : ` to ${clock(end, base)}`}
				</span>
			</Button>
		</li>
	{/each}
</ul>
