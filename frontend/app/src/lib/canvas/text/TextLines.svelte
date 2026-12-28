<script lang="ts">
	// The item's lines of text as a span-labeling surface (the doccano interaction): each line reads at full size, its
	// spans underlined in their class's colour, one lane under another where they overlap, with the class at each span's
	// end. Selecting a stretch of a line makes a span there and opens the class picker on it (a digit labels a selection
	// directly); a span pressed is selected, and its edges are dragged by their handles or moved with Alt+←/→ (the end)
	// and Alt+Shift+←/→ (the start). A line's text is corrected in place, and the spans in it follow the words they
	// marked (`../span-remap.ts`). Another version's spans, when one is compared, are drawn dashed under the line's own.
	//
	// Offsets are read from the DOM by each stretch's `data-offset`: the text nodes inside a line are only its stretches,
	// so a selection's ends map to characters of the line whatever else (class tags, handles) is drawn between them.
	import { Check, Pencil, X } from '@lucide/svelte';
	import { tick, untrack } from 'svelte';
	import { on } from 'svelte/events';
	import { SvelteMap } from 'svelte/reactivity';
	import { Button } from '@ui-kit/core/button';
	import { Textarea } from '@ui-kit/core/textarea';
	import { cn } from '@ui-kit/core/utils';
	import type { AnnotatorController } from '../controller.svelte.ts';
	import { movedEdge, spansOf, type SpanMark, type TextLine } from '#lib/labels/spans.ts';
	import MarkedText from '#lib/labels/MarkedText.svelte';
	import { pointAt, pointLength, toPoints } from '#lib/labels/codepoints.ts';

	let {
		controller,
		lines,
		ghosts = new Map(),
		large = false,
		testid = 'text-lines',
	}: {
		controller: AnnotatorController;
		lines: readonly TextLine[];
		/** Another version's spans per line (by the line's text), drawn dashed. */
		ghosts?: ReadonlyMap<string, readonly SpanMark[]>;
		/** The item is its text (a document read at reading size), not a lane under a picture or a recording. */
		large?: boolean;
		testid?: string;
	} = $props();

	const editing = $derived(controller.editing);
	const colour = (label: string): string =>
		controller.classColour.get(label) ?? 'var(--muted-foreground)';

	/** A handle's drag in progress: the span, its edge and where the edges stand now. */
	let drag = $state<{ index: number; edge: 'start' | 'end'; start: number; end: number } | null>(
		null,
	);

	function marksOf(line: TextLine): SpanMark[] {
		const all = line.index < 0 ? [] : spansOf(controller.rows, line.id, pointLength(line.text));
		const marks = all.filter((m) => !controller.hiddenShapes.has(m.index));
		const d = drag;
		return d
			? marks.map((m) => (m.index === d.index ? { ...m, start: d.start, end: d.end } : m))
			: marks;
	}

	/** A point in the DOM as a character of its line, or null outside any line. A point inside a stretch is its
	 *  character; one between stretches (on a class tag, a handle, or the line itself) is the edge of the next stretch,
	 *  or the line's end when none follows: browsers put a selection's ends at such points. */
	function offsetAt(node: Node | null, at: number): number | null {
		if (node === null) return null;
		const element = node instanceof Element ? node : node.parentElement;
		const lineEl = element?.closest<HTMLElement>('[data-line]');
		if (!lineEl) return null;
		for (const stretch of lineEl.querySelectorAll<HTMLElement>('[data-offset]')) {
			const base = Number(stretch.dataset.offset);
			const span = document.createRange();
			span.selectNodeContents(stretch);
			const where = span.comparePoint(node, at);
			if (where < 0) return base;
			if (where > 0) continue;
			// The DOM counts UTF-16 units; a span counts code points (`#lib/labels/codepoints.ts`).
			if (node instanceof Text && stretch.contains(node)) return base + toPoints(node.data, at);
			return base + (at > 0 ? pointLength(stretch.textContent ?? '') : 0);
		}
		const text = lines[Number(lineEl.dataset.line)]?.text;
		return text === undefined ? null : pointLength(text);
	}

	/** The selection inside one line, trimmed of the spaces at its ends, or null. */
	function selected(): { line: TextLine; start: number; end: number } | null {
		const sel = window.getSelection();
		if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
		const range = sel.getRangeAt(0);
		const host = (n: Node) =>
			(n instanceof Element ? n : n.parentElement)?.closest<HTMLElement>('[data-line]') ?? null;
		const lineEl = host(range.startContainer);
		if (!lineEl || lineEl !== host(range.endContainer)) return null;
		const line = lines[Number(lineEl.dataset.line)];
		const a = offsetAt(range.startContainer, range.startOffset);
		const b = offsetAt(range.endContainer, range.endOffset);
		if (!line || a === null || b === null) return null;
		let start = Math.min(a, b);
		let end = Math.max(a, b);
		while (start < end && /\s/u.test(pointAt(line.text, start))) start += 1;
		while (end > start && /\s/u.test(pointAt(line.text, end - 1))) end -= 1;
		return end > start ? { line, start, end } : null;
	}

	function onselectionchange(): void {
		const chosen = selected();
		// Text being selected is what a class key labels next, not the annotation selected before.
		if (chosen !== null && controller.selectedIndex !== null) controller.select(null);
		controller.textSelection = chosen
			? {
					line: chosen.line.index >= 0 ? chosen.line.index : { text: chosen.line.text },
					start: chosen.start,
					end: chosen.end,
				}
			: null;
	}

	/** Whether the press under way has selected text. One on words selected before it is a click, as in any text: it lets
	 *  go of them and marks nothing, so of a double click on them the second press selects, and marks. */
	let selecting = false;

	/** A press let go of on a line: over the stretch it selected, a span there with its picker open; one that selected
	 *  nothing picks the shortest span under the pointer. */
	function onpointerup(e: PointerEvent, at: TextLine): void {
		if (drag !== null) return;
		const chosen = editing && selecting ? selected() : null;
		if (!chosen) {
			const stretch = (e.target as Element | null)?.closest<HTMLElement>('[data-offset]');
			if (stretch && (!selecting || window.getSelection()?.isCollapsed !== false)) {
				const offset = Number(stretch.dataset.offset);
				pick(marksOf(at).filter((m) => m.start <= offset && m.end > offset));
			}
			return;
		}
		window.getSelection()?.removeAllRanges();
		controller.textSelection = null;
		const line = chosen.line.index >= 0 ? chosen.line.index : { text: chosen.line.text };
		controller.addTextSpan(line, chosen.start, chosen.end);
	}

	/** A press on a stretch with no selection picks the shortest span over it. */
	function pick(covering: readonly SpanMark[]): void {
		if (controller.picker !== null) return;
		const shortest = covering.toSorted((a, b) => a.end - a.start - (b.end - b.start))[0];
		if (shortest) controller.select(shortest.index);
	}

	function caretAt(x: number, y: number): { node: Node; offset: number } | null {
		const doc = document as Document & {
			caretPositionFromPoint?: (
				x: number,
				y: number,
			) => { offsetNode: Node; offset: number } | null;
		};
		const position = doc.caretPositionFromPoint?.(x, y);
		if (position) return { node: position.offsetNode, offset: position.offset };
		const range = document.caretRangeFromPoint?.(x, y);
		return range ? { node: range.startContainer, offset: range.startOffset } : null;
	}

	function grab(e: PointerEvent, line: TextLine, mark: SpanMark, edge: 'start' | 'end'): void {
		if (!editing) return;
		e.preventDefault();
		e.stopPropagation();
		drag = { index: mark.index, edge, start: mark.start, end: mark.end };
		const move = (ev: PointerEvent) => {
			const d = drag;
			const caret = caretAt(ev.clientX, ev.clientY);
			const at = caret ? offsetAt(caret.node, caret.offset) : null;
			if (!d || at === null) return;
			const next = movedEdge({ start: d.start, end: d.end }, d.edge, at, pointLength(line.text));
			if (next) drag = { ...d, ...next };
		};
		// On the window: the handle is drawn again as the edge moves, so it cannot hold the pointer.
		const stopMove = on(window, 'pointermove', move);
		const stopUp = on(window, 'pointerup', () => {
			const d = drag;
			drag = null;
			stopMove();
			stopUp();
			if (d) controller.resizeSpan(d.index, d.start, d.end);
		});
	}

	/** The lines being corrected (`lineKey`), each with its text as typed so far: opening another keeps what was typed. */
	const fixing = new SvelteMap<string, string>();

	/** Close the editor of line `n`; the focus goes back to the button it was opened by. */
	async function close(line: TextLine, n: number): Promise<void> {
		fixing.delete(lineKey(line));
		await tick();
		root?.querySelector<HTMLElement>(`[data-correct="${n}"]`)?.focus();
	}

	/** Apply the correction typed for `line`; one typed before the canvas stopped taking edits stays in its editor. */
	function correct(line: TextLine, n: number, text: string): void {
		if (!editing) return;
		void close(line, n);
		if (text === line.text) return;
		if (line.index >= 0) controller.updateField(line.index, 'text', text);
		else controller.ensureDocument(text);
	}

	const lineKey = (line: TextLine): string => (line.index >= 0 ? line.id : 'document');

	let root = $state<HTMLDivElement | null>(null);
	// An annotation chosen (in the list, on the canvas) lets go of text selected in these lines.
	$effect(() => {
		if (controller.selectedIndex === null) return;
		untrack(() => {
			const sel = window.getSelection();
			if (sel && !sel.isCollapsed && root?.contains(sel.anchorNode)) sel.removeAllRanges();
		});
	});
</script>

{#snippet handle(line: TextLine, m: SpanMark, edge: 'start' | 'end')}<span
		class="relative inline-block w-0 select-none"
		aria-hidden="true"
		data-testid={`span-handle-${edge}`}
		onpointerdown={(e) => grab(e, line, m, edge)}
	><span class="bg-primary absolute -top-6 -left-1 h-2.5 w-2 cursor-ew-resize rounded-full"></span></span>{/snippet}

<svelte:document {onselectionchange} />

<div class="flex flex-col gap-1" data-testid={testid} bind:this={root}>
	{#each lines as line, n (lineKey(line))}
		{@const marks = marksOf(line)}
		{@const draft = fixing.get(lineKey(line))}
		<div
			class={cn(
				'group flex items-start gap-2 px-1',
				line.index >= 0 && controller.selectedIndex === line.index && 'bg-accent/40',
			)}
			data-testid="text-line"
		>
			<span
				class="text-muted-foreground mt-2 w-7 shrink-0 text-right text-xs tabular-nums select-none"
				title={line.label ? `Line ${n + 1}: ${line.label}` : `Line ${n + 1}`}>{n + 1}</span
			>
			<div class="min-w-0 flex-1">
				{#if draft !== undefined}
					<!-- Its keys are its own, its buttons' too: none reaches the canvas. -->
					<!-- svelte-ignore a11y_no_static_element_interactions -->
					<div
						class="flex flex-col gap-1 py-1"
						data-testid="text-line-editor"
						onkeydown={(e) => {
							e.stopPropagation();
							if (e.key === 'Escape' && !e.isComposing) void close(line, n);
							else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
								// Saving with a correction open saves it: the correction is applied first.
								e.preventDefault();
								correct(line, n, draft);
								void controller.save();
							}
						}}
					>
						<Textarea
							class={large ? 'text-base' : 'text-sm'}
							aria-label={`Correct line ${n + 1}`}
							value={draft}
							readonly={!editing}
							{@attach (field: HTMLElement) => field.focus()}
							oninput={(e) => fixing.set(lineKey(line), e.currentTarget.value)}
							onkeydown={(e) => {
								// The Enter that ends a word written with an input method is that word's.
								if (e.isComposing) return;
								if (e.key === 'Enter' && !e.shiftKey) {
									e.preventDefault();
									correct(line, n, draft);
								}
							}}
						/>
						<div class="flex gap-1">
							<Button
								size="xs"
								disabled={!editing}
								title={controller.heldHint}
								onclick={() => correct(line, n, draft)}
							>
								<Check class="size-3.5" /> Apply
							</Button>
							<Button size="xs" variant="ghost" onclick={() => void close(line, n)}>
								<X class="size-3.5" /> Cancel
							</Button>
							<span class="text-muted-foreground self-center text-xs"
								>Enter applies (Shift+Enter for a new line), Escape cancels. The spans in it follow
								the words they marked; a span whose words are gone is removed.</span
							>
						</div>
					</div>
				{:else}
					{#snippet edge(m: SpanMark, at: 'start' | 'end')}{@render handle(line, m, at)}{/snippet}
					<MarkedText
						text={line.text}
						{marks}
						ghosts={ghosts.get(line.text)}
						{colour}
						selected={controller.selectedIndex}
						{large}
						title={(covering, compared) =>
							[
								...covering.map((m) => m.label || 'no class'),
								...compared.map((g) => `${g.label || 'no class'} (compared)`),
							].join(' · ') || undefined}
						edge={editing ? edge : undefined}
						class={editing ? 'cursor-text' : ''}
						data-line={n}
						data-testid={`${testid}-line-${n}`}
						onpointerdown={() => (selecting = false)}
						onselectstart={() => (selecting = true)}
						onpointerup={(e) => onpointerup(e, line)}
					/>
				{/if}
			</div>
			{#if editing && draft === undefined}
				<Button
					variant="ghost"
					size="icon-xs"
					class="mt-1 opacity-60 group-hover:opacity-100"
					aria-label={`Correct the text of line ${n + 1}`}
					title="Correct this line's text"
					data-correct={n}
					onclick={() => fixing.set(lineKey(line), line.text)}
				>
					<Pencil class="size-3.5" />
				</Button>
			{/if}
		</div>
	{/each}
</div>
