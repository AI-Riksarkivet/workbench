<script lang="ts">
	// A line of text with its spans: each underlined in its class's colour, one lane under another where they overlap, with
	// the class at each span's end. Another reading's spans are drawn dashed, on lanes of their own under them.
	//
	// The text nodes inside the line are only its stretches, each with the character it starts at (`data-offset`), so a
	// point in the DOM maps to a character of the line whatever else (class tags, handles) is drawn between them.
	import type { Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';
	import { cn } from '@ui-kit/core/utils';
	import { segmentText, spanLanes, type SpanMark } from './spans.ts';

	let {
		text,
		marks,
		ghosts = [],
		ghostTags = false,
		colour,
		ghostColour = colour,
		selected = null,
		large = false,
		title,
		edge,
		class: className,
		...rest
	}: {
		text: string;
		marks: readonly SpanMark[];
		/** The other reading's spans, drawn dashed. */
		ghosts?: readonly SpanMark[];
		/** Whether a dashed span carries its class at its end too. */
		ghostTags?: boolean;
		colour: (label: string) => string;
		/** The ghosts' colours, where a class of theirs may have another. */
		ghostColour?: (label: string) => string;
		/** The row whose span is tinted. */
		selected?: number | null;
		/** Read at a document's size, not a lane's. */
		large?: boolean;
		/** A stretch's tooltip, from the spans over it. */
		title?: (covering: readonly SpanMark[], ghosts: readonly SpanMark[]) => string | undefined;
		/** What is drawn at an edge of the selected span. */
		edge?: Snippet<[SpanMark, 'start' | 'end']>;
	} & Omit<HTMLAttributes<HTMLParagraphElement>, 'title'> = $props();

	const LANE = 5;
	const lanes = $derived(spanLanes(marks));
	const laneCount = $derived(1 + Math.max(0, ...lanes.values()));
	const ghostLanes = $derived(spanLanes(ghosts));
	const depth = $derived(
		laneCount + (ghosts.length > 0 ? 1 + Math.max(...ghostLanes.values()) : 0),
	);
	const ends = $derived(Map.groupBy(marks, (m) => m.end));
	const ghostEnds = $derived(
		ghostTags ? Map.groupBy(ghosts, (m) => m.end) : new Map<number, SpanMark[]>(),
	);
	const handled = $derived(edge ? marks.filter((m) => m.index === selected) : []);

	/** The underlines a stretch carries: its spans' and the other reading's, one lane each, the selected span tinted. */
	function stretchStyle(
		covering: readonly SpanMark[],
		ghostCovering: readonly SpanMark[],
	): { image: string; size: string; position: string } {
		const image: string[] = [];
		const size: string[] = [];
		const position: string[] = [];
		for (const m of covering) {
			const c = colour(m.label);
			image.push(`linear-gradient(${c}, ${c})`);
			size.push('100% 3px');
			position.push(`0 calc(100% - ${(lanes.get(m.index) ?? 0) * LANE}px)`);
			if (m.index === selected) {
				image.push(
					`linear-gradient(color-mix(in oklab, ${c} 22%, transparent), color-mix(in oklab, ${c} 22%, transparent))`,
				);
				size.push('100% 100%');
				position.push('0 0');
			}
		}
		for (const m of ghostCovering) {
			const c = ghostColour(m.label);
			image.push(`repeating-linear-gradient(90deg, ${c} 0 4px, transparent 4px 7px)`);
			size.push('100% 2px');
			position.push(`0 calc(100% - ${(laneCount + (ghostLanes.get(m.index) ?? 0)) * LANE}px)`);
		}
		return { image: image.join(', '), size: size.join(', '), position: position.join(', ') };
	}
</script>

<p
	{...rest}
	class={cn('break-words whitespace-pre-wrap', large ? 'text-base' : 'text-sm', className)}
	style:line-height={`${(large ? 30 : 24) + depth * LANE}px`}
>{#each segmentText(text, marks, ghosts) as seg (seg.start)}{@const ghostCovering = ghosts.filter((g) => g.start <= seg.start && g.end >= seg.end)}{@const style = stretchStyle(seg.covering, ghostCovering)}{#each handled.filter((m) => m.start === seg.start) as m (m.index)}{@render edge?.(
				m,
				'start',
			)}{/each}<span
			data-offset={seg.start}
			class={cn(seg.covering.length > 0 && 'cursor-pointer')}
			style:background-image={style.image || undefined}
			style:background-size={style.size || undefined}
			style:background-position={style.position || undefined}
			style:background-repeat="no-repeat"
			style:padding-bottom={seg.covering.length + ghostCovering.length > 0
				? `${depth * LANE}px`
				: undefined}
			title={title?.(seg.covering, ghostCovering)}
			data-testid={seg.covering.length > 0 ? 'span-stretch' : undefined}>{seg.text}</span
		>{#each handled.filter((m) => m.end === seg.end) as m (m.index)}{@render edge?.(m, 'end')}{/each}{#each ends.get(seg.end) ?? [] as m (m.index)}<span
				class="ml-0.5 px-1 align-super text-xs select-none"
				style:color={colour(m.label)}
				style:outline={`1px solid ${colour(m.label)}`}
				data-span-end={m.index}
				data-testid="span-tag"
				aria-hidden="true">{m.label || '?'}</span
			>{/each}{#each ghostEnds.get(seg.end) ?? [] as m (m.index)}<span
				class="ml-0.5 px-1 align-super text-xs select-none"
				style:color={ghostColour(m.label)}
				style:outline={`1px dashed ${ghostColour(m.label)}`}
				data-testid="ghost-tag"
				aria-hidden="true">{m.label || '?'}</span
			>{/each}{/each}</p>
