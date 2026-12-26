<script lang="ts">
	/**
	 * A text item in the Player: its words as the dataset holds them, with the spans the published labels mark in them,
	 * drawn as the labeling canvas draws them; the second of two publishes dashed. Where the text was other words when it
	 * was labelled, the labels are drawn in the words they were made in, under the item's own, and that is said. Pointing at
	 * a marked stretch says what its label says.
	 */
	import PointerCard from '@workbench/gpu/PointerCard.svelte';
	import type { MarkBox } from '@workbench/gpu/pointer-card';
	import MarkedText from '#lib/labels/MarkedText.svelte';
	import type { SpanMark } from '#lib/labels/spans.ts';
	import { UNCLASSED } from '#lib/labels/strip-lanes.ts';
	import { labelAt, marksOn, type DrawnLabels } from '#lib/explore/drawn-labels.ts';
	import type { PointedLabel } from '#lib/explore/labels-on-picture.svelte.ts';
	import LabelFacts from './LabelFacts.svelte';

	let {
		text,
		title,
		drawn,
		lit,
	}: {
		/** The item's words, or null while they are not read: then no word is said of whether they changed. */
		text: string | null;
		title: string;
		drawn: readonly DrawnLabels[];
		/** The label the list beside the text points at. */
		lit: PointedLabel | null;
	} = $props();

	interface Line {
		text: string;
		/** The publishes that marked these words: the first's spans solid, the second's dashed. */
		solid: { drawn: DrawnLabels; marks: SpanMark[] } | null;
		dashed: { drawn: DrawnLabels; marks: SpanMark[] } | null;
		changed: string | null;
	}
	const lines = $derived.by((): Line[] => {
		const own: Line = {
			text: text ?? drawn.find((one) => one.document)?.document?.text ?? '',
			solid: null,
			dashed: null,
			changed: null,
		};
		const out = [own];
		for (const one of drawn) {
			const { document } = one;
			if (document === null) continue;
			const marked = { drawn: one, marks: marksOn(one, document) };
			if (marked.marks.length === 0) continue;
			let line = own;
			if (document.text !== own.text) {
				line = {
					text: document.text,
					solid: null,
					dashed: null,
					changed:
						text === null
							? null
							: `The text has changed since ${one.name} labelled it. It was then:`,
				};
				out.push(line);
			}
			if (one.outlined) line.dashed = marked;
			else line.solid = marked;
		}
		return out;
	});
	const colourIn =
		(of: Line['solid']) =>
		(label: string): string =>
			of?.drawn.colours.get(label) ?? UNCLASSED;

	let host = $state<HTMLDivElement | null>(null);
	let pointed = $state.raw<(PointedLabel & { x: number; y: number; mark: MarkBox }) | null>(null);
	const said = $derived(pointed ? labelAt(drawn, pointed) : null);
	const litOn = (line: Line): number | null =>
		line.solid !== null && lit?.table === line.solid.drawn.publish.table ? lit.row : null;

	/** The shortest span over the stretch under the pointer. */
	function onpointermove(e: PointerEvent): void {
		const stretch = (e.target as Element).closest<HTMLElement>('[data-offset]');
		const at = stretch?.closest<HTMLElement>('[data-line]');
		const line = at ? lines[Number(at.dataset.line)] : undefined;
		const offset = Number(stretch?.dataset.offset);
		const over = [line?.solid, line?.dashed]
			.flatMap((of) => (of?.marks ?? []).map((mark) => ({ mark, table: of!.drawn.publish.table })))
			.filter(({ mark }) => mark.start <= offset && mark.end > offset)
			.toSorted((a, b) => a.mark.end - a.mark.start - (b.mark.end - b.mark.start))[0];
		if (!over || !at || host === null || e.buttons !== 0) {
			pointed = null;
			return;
		}
		const box = host.getBoundingClientRect();
		// The words of the span, as many lines as they run over.
		const words = [...at.querySelectorAll<HTMLElement>('[data-offset]')]
			.filter((el) => {
				const start = Number(el.dataset.offset);
				return start >= over.mark.start && start < over.mark.end;
			})
			.map((el) => el.getBoundingClientRect());
		pointed = {
			table: over.table,
			row: over.mark.index,
			x: e.clientX - box.left,
			y: e.clientY - box.top,
			mark: {
				left: Math.min(...words.map((r) => r.left)) - box.left,
				top: Math.min(...words.map((r) => r.top)) - box.top,
				right: Math.max(...words.map((r) => r.right)) - box.left,
				bottom: Math.max(...words.map((r) => r.bottom)) - box.top,
			},
		};
	}
</script>

<div bind:this={host} class="media relative min-h-24 flex-1" data-testid="viewer-media">
	<!-- Focusable, so a long text is scrolled with the keyboard. -->
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<div
		class="focus-visible:ring-ring absolute inset-0 flex flex-col gap-4 overflow-y-auto px-4 py-3 outline-none focus-visible:ring-2 focus-visible:ring-inset"
		role="region"
		aria-label={`Text of ${title}`}
		tabindex="0"
		{onpointermove}
		onpointerleave={() => (pointed = null)}
	>
		{#each lines as line, i (i)}
			{#if line.changed}
				<p class="text-muted-foreground -mb-2 text-xs">{line.changed}</p>
			{/if}
			<div data-line={i}>
				<MarkedText
					text={line.text}
					marks={line.solid?.marks ?? []}
					ghosts={line.dashed?.marks ?? []}
					ghostTags
					colour={colourIn(line.solid)}
					ghostColour={colourIn(line.dashed)}
					selected={litOn(line)}
					large
					class="max-w-prose [&_[data-offset]]:cursor-text"
					data-testid="item-text"
				/>
			</div>
		{/each}
	</div>
	{#if pointed && said && host}
		<PointerCard
			x={pointed.x}
			y={pointed.y}
			mark={pointed.mark}
			within={{ width: host.clientWidth, height: host.clientHeight }}
			data-testid="label-card"
		>
			<div class="p-2.5"><LabelFacts drawn={said.drawn} label={said.label} /></div>
		</PointerCard>
	{/if}
</div>
