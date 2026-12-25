/**
 * How a panel's toolbar line and footer fit their width (the glossary's Panel): by measurement, never by a breakpoint.
 * Each item of a row declares what it gives up when the row is too narrow, in steps, each at a priority: `icon` (its
 * words go, its icon stays, the words its tooltip), `short` (a shorter wording), `more` (it moves into the panel's
 * More), `hide` (it goes), `truncate` (it may shrink, its text cut, down to a floor;
 * one declared again later, down to a lower one). The row takes the lowest priority
 * step left, of any item, until what is left fits; an item takes its steps in order. What the row never gives up is
 * not an item, or an item whose last step is `truncate`. Pure, so the decision is a function of the widths alone: the
 * same widths and room give the same answer, and more room gives every step back (`fit.svelte.ts` measures the row).
 */

export type FitKind = 'icon' | 'short' | 'more' | 'hide' | 'truncate';
const KINDS: readonly FitKind[] = ['icon', 'short', 'more', 'hide', 'truncate'];

/** One step an item takes when its row is too narrow. `floor`: for `truncate`, the width it never shrinks below. */
export interface FitStep {
	kind: FitKind;
	priority: number;
	floor: number;
}

/** An item as measured: `widths[k]` is what it takes of the row once it has taken its first `k` steps (an item gone
 *  takes back its gap, so less than nothing), and `priorities[k]` the priority of its step `k + 1`. */
export interface FitMeasure {
	id: string;
	widths: readonly number[];
	priorities: readonly number[];
}

/** Read an item's steps from their attribute, `kind:priority[:floor]` each, comma separated. */
export function parseSteps(attr: string): FitStep[] {
	return attr
		.split(',')
		.filter((part) => part.trim() !== '')
		.map((part) => {
			const [kind, priority, floor] = part.trim().split(':');
			if (!KINDS.includes(kind as FitKind)) throw new TypeError(`unknown fit step: ${part}`);
			return { kind: kind as FitKind, priority: Number(priority), floor: Number(floor ?? 0) };
		});
}

/** An item's steps as their attribute. */
export function stepsAttr(steps: readonly FitStep[]): string {
	return steps
		.map((s) => (s.floor > 0 ? `${s.kind}:${s.priority}:${s.floor}` : `${s.kind}:${s.priority}`))
		.join(',');
}

/** What the first `stage` of an item's steps ask of how it is drawn. */
export function flags(
	steps: readonly FitStep[],
	stage: number,
): { iconic: boolean; shortened: boolean; gone: boolean } {
	const taken = steps.slice(0, stage).map((s) => s.kind);
	return {
		iconic: taken.includes('icon'),
		shortened: taken.includes('short'),
		gone: taken.includes('more') || taken.includes('hide'),
	};
}

/** How many of its steps each item takes so that `fixed` (what is no item) and the items fit `available`. */
export function decide(
	available: number,
	fixed: number,
	items: readonly FitMeasure[],
): Map<string, number> {
	const stages = new Map(items.map((it) => [it.id, 0]));
	let used = fixed + items.reduce((sum, it) => sum + (it.widths[0] ?? 0), 0);
	while (used > available + 0.5) {
		let next: FitMeasure | null = null;
		for (const it of items) {
			const stage = stages.get(it.id) ?? 0;
			if (stage >= it.priorities.length) continue;
			if (next === null || it.priorities[stage]! < next.priorities[stages.get(next.id) ?? 0]!)
				next = it;
		}
		if (next === null) break;
		const stage = stages.get(next.id) ?? 0;
		used += (next.widths[stage + 1] ?? 0) - (next.widths[stage] ?? 0);
		stages.set(next.id, stage + 1);
	}
	return stages;
}
