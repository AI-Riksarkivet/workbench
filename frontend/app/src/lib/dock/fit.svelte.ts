/**
 * A panel's rows fitted to their width by measurement (`fit.ts` decides): `PanelFrame` attaches `fitRow` to its
 * toolbar's lines and its footer, and each item of a row is a `FitItem` declaring its steps. The row is measured on a
 * hidden copy of itself, laid out at its natural width with its items drawn at each stage in turn, whenever what it
 * holds changes; its width is watched, and the decision is written only when it changes. Since the copy is drawn from
 * the attributes alone, what the row shows now never changes what it measures, so a decision cannot feed back into
 * the next.
 *
 * The contract every item keeps: its width at each stage depends on its own contents and stage alone, never on the
 * row's or the panel's width. A width is measured once and reused on every resize, so an item hidden or resized by a
 * breakpoint or a container query is measured at one width and drawn at another. An item the panel's width decides
 * on is drawn or not (`{#if}`), which the row sees as a change and measures again. No guard checks this: one would
 * have to measure on every resize, which is what the reuse saves; the browser suite's resize tests hold it.
 *
 * An item in use is never folded away: while it holds the focus or an open popup (a trigger with
 * `aria-expanded="true"`), it may still give up its words or shorten but not go to More, which would leave the popup
 * anchored to nothing. The row decides again when the focus leaves it or the popup closes.
 */
import { getContext, setContext, untrack } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import { SvelteMap } from 'svelte/reactivity';
import { ownWindow, resizeObserverIn } from '#lib/element-size.ts';
import { decide, flags, parseSteps, type FitMeasure, type FitStep } from './fit.ts';

/** How many steps each item of a panel's rows has taken, read by the items and by what holds their folded copies. */
export class FitState {
	#stages = new SvelteMap<string, number>();
	#floors = new SvelteMap<string, number>();

	stage(id: string): number {
		return this.#stages.get(id) ?? 0;
	}

	/** The width a truncating item keeps: its declared floor, or its own width where that is less. */
	floor(id: string): number | undefined {
		return this.#floors.get(id);
	}

	/** Record a row's decision and its items' floors, writing only what changed. */
	settle(stages: ReadonlyMap<string, number>, floors: ReadonlyMap<string, number>): void {
		for (const [id, stage] of stages)
			if (this.#stages.get(id) !== stage) this.#stages.set(id, stage);
		for (const [id, floor] of floors)
			if (this.#floors.get(id) !== floor) this.#floors.set(id, floor);
	}

	/** Forget items a row no longer holds, so nothing draws a folded copy of what is gone. */
	forget(ids: Iterable<string>): void {
		for (const id of ids) {
			this.#stages.delete(id);
			this.#floors.delete(id);
		}
	}
}

const FIT = Symbol('fit');

export function provideFit(state: FitState): void {
	setContext(FIT, state);
}

/** The panel's fit state, or null outside a panel (an item drawn there takes no step). */
export function useFit(): FitState | null {
	return getContext<FitState | undefined>(FIT) ?? null;
}

/** Draw an element as its steps' first `stage` ask (`PanelFrame`'s rules read these attributes). */
function markStage(el: HTMLElement, steps: readonly FitStep[], stage: number): void {
	const f = flags(steps, stage);
	el.toggleAttribute('data-fit-iconic', f.iconic);
	el.toggleAttribute('data-fit-shortened', f.shortened);
	el.toggleAttribute('data-fit-gone', f.gone);
}

/** A row's items at each stage, with whether each stage folds the item away, and the floor of each that truncates. */
type Measured = {
	fixed: number;
	items: (FitMeasure & { gone: boolean[] })[];
	floors: ReadonlyMap<string, number>;
};

/** What the items of `row` take at each stage, and what the row takes besides them, measured on a hidden copy. */
function measure(row: HTMLElement): Measured {
	const copy = row.cloneNode(true) as HTMLElement;
	copy.setAttribute('aria-hidden', 'true');
	copy.inert = true;
	copy.removeAttribute('role');
	copy.removeAttribute('aria-label');
	for (const el of copy.querySelectorAll('[id]')) el.removeAttribute('id');
	Object.assign(copy.style, {
		position: 'absolute',
		left: '0',
		top: '0',
		visibility: 'hidden',
		pointerEvents: 'none',
		width: 'max-content',
		maxWidth: 'none',
		minWidth: '0',
	});
	row.parentElement!.append(copy);
	try {
		const els = [...copy.querySelectorAll<HTMLElement>('[data-fit]')];
		// An item's floor is drawn as its least width; measured, it is its own width or the floor, the lesser.
		for (const el of els) el.style.minWidth = '';
		const all = els.map((el) => ({ el, steps: parseSteps(el.dataset.fit ?? '') }));
		const deepest = Math.max(0, ...all.map((it) => it.steps.length));
		const widths = all.map((): number[] => []);
		for (let stage = 0; stage <= deepest; stage++) {
			all.forEach(({ el, steps }) => markStage(el, steps, Math.min(stage, steps.length)));
			all.forEach(({ el, steps }, i) => {
				if (stage > steps.length) return;
				const step = stage > 0 ? steps[stage - 1]! : null;
				if (step?.kind === 'truncate') {
					widths[i]!.push(Math.min(step.floor, widths[i]![stage - 1]!));
					return;
				}
				const gap = parseFloat(ownWindow(el).getComputedStyle(el.parentElement!).columnGap) || 0;
				widths[i]!.push(flags(steps, stage).gone ? -gap : el.getBoundingClientRect().width);
			});
		}
		all.forEach(({ el, steps }) => markStage(el, steps, 0));
		const natural = copy.getBoundingClientRect().width;
		const items = all.map(({ el, steps }, i) => ({
			id: el.dataset.fitId ?? String(i),
			widths: widths[i]!,
			priorities: steps.map((s) => s.priority),
			gone: steps.map((_, k) => flags(steps, k + 1).gone),
		}));
		const floors = new Map<string, number>();
		items.forEach((it, i) => {
			const k = all[i]!.steps.findIndex((s) => s.kind === 'truncate');
			if (k >= 0) floors.set(it.id, it.widths[k + 1]!);
		});
		return { fixed: natural - items.reduce((sum, it) => sum + it.widths[0]!, 0), items, floors };
	} finally {
		copy.remove();
	}
}

/** The room `row` gives its contents. */
function room(row: HTMLElement): number {
	const style = ownWindow(row).getComputedStyle(row);
	return row.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
}

/** The ids of `row`'s items in use: holding `focused`, or a trigger whose popup is open. */
function inUse(row: HTMLElement, focused: Element | null): Set<string> {
	const ids = new Set<string>();
	for (const el of row.querySelectorAll<HTMLElement>('[data-fit-id]'))
		if (
			(focused !== null && el.contains(focused)) ||
			el.querySelector('[aria-expanded="true"]') !== null
		)
			ids.add(el.dataset.fitId!);
	return ids;
}

/** Fit `row`'s items to its width, recording each decision in `state`. */
export function fitRow(state: FitState): Attachment<HTMLElement> {
	return (row) => {
		let measured: Measured | null = null;
		/** The items this row decided for last. */
		let held = new Set<string>();
		const apply = (focused: Element | null = row.ownerDocument.activeElement) => {
			if (!row.isConnected || row.clientWidth === 0) return;
			measured ??= measure(row);
			// An item in use keeps no step past the last before the first that would fold it away, unless it already
			// took one: what it gives up then is taken from the items around it.
			const busy = inUse(row, focused);
			const items = measured.items.map((it) => {
				const until = it.gone.indexOf(true);
				if (!busy.has(it.id) || until < 0 || state.stage(it.id) > until) return it;
				return {
					...it,
					widths: it.widths.slice(0, until + 1),
					priorities: it.priorities.slice(0, until),
				};
			});
			const stages = decide(room(row), measured.fixed, items);
			state.forget([...held].filter((id) => !stages.has(id)));
			held = new Set(stages.keys());
			state.settle(stages, measured.floors);
		};
		const remeasure = () => {
			measured = null;
			apply();
		};
		const view = ownWindow(row);
		const resized = resizeObserverIn(row, () => apply());
		resized.observe(row);
		// What the row holds changed (a count, a chip, an item come or gone): its widths are measured again. A popup
		// opened or closed changes no width, only whether its item may fold.
		const changed = new view.MutationObserver((records) => {
			if (records.every((r) => r.attributeName === 'aria-expanded')) apply();
			else remeasure();
		});
		changed.observe(row, {
			childList: true,
			subtree: true,
			characterData: true,
			attributes: true,
			attributeFilter: ['class', 'disabled', 'data-fit', 'aria-expanded'],
		});
		// The focus leaving an item lets it fold; where it goes is the event's, the document's not yet moved.
		const left = (e: FocusEvent) =>
			apply(e.relatedTarget instanceof Element ? e.relatedTarget : null);
		row.addEventListener('focusout', left);
		void row.ownerDocument.fonts?.ready.then(remeasure);
		// The attachment depends on nothing it writes: the decision is the observers', never the effect's to re-run.
		untrack(remeasure);
		return () => {
			resized.disconnect();
			changed.disconnect();
			row.removeEventListener('focusout', left);
			untrack(() => state.forget(held));
		};
	};
}
