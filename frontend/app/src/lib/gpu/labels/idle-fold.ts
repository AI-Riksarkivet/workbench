/**
 * The work the label layer leaves to the app's next idle moment (`requestIdleCallback`): the fold of the delta batch
 * back into the base (`scene.ts`), so an edited shape is drawn above the others until then and returns to its place
 * after, and the choice of the name chips. Every run asked and not yet run is kept, so the browser suite can hold them
 * (`holdFolds`) to read an edited shape on top, and run every one now (`runIdleNow`) rather than wait for an idle moment
 * it cannot see, both through `#lib/media/image/test-hooks.ts`.
 */

/** The longest a run waits for an idle moment before it runs in a task of its own: a page kept busy (a loaded machine,
 *  a software GPU) may have none for seconds, and the chips chosen for the view before would stay, and an edited shape
 *  stay drawn above the others, that long. Measured 2026-12-13 in the browser suite at a one-minute load of 46 on 20
 *  cores: no idle moment came in 10 s after a zoom. A run given its deadline this way is told no time is left
 *  (`timeRemaining()` 0), so a fold goes on step by step in tasks of its own. */
const IDLE_DEADLINE_MS = 250;

let held = false;
/** The runs asked and neither run nor cancelled. */
const pending = new Set<{ readonly work: IdleWork }>();

/** Work for an idle moment, given its deadline, or null when it is run outside one (`runIdleNow`). */
export type IdleWork = (deadline: IdleDeadline | null) => void;

/** Run `work` once the app is next idle, or `IDLE_DEADLINE_MS` on if it is not idle by then (or, while the runs are
 *  held, once they are let go); the function returned cancels it. */
export function whenIdle(work: IdleWork): () => void {
	const entry = { work };
	pending.add(entry);
	const asked = requestIdleCallback(
		(deadline) => {
			// Held, it stays waiting for `holdFolds(false)` or `runIdleNow`.
			if (held || !pending.delete(entry)) return;
			work(deadline);
		},
		{ timeout: IDLE_DEADLINE_MS },
	);
	return () => {
		pending.delete(entry);
		cancelIdleCallback(asked);
	};
}

/** Run every idle run waiting now, held or not and whether or not its idle moment came; answers how many ran. A run
 *  asked by one of them waits for the next idle moment. */
export function runIdleNow(): number {
	const waiting = [...pending];
	pending.clear();
	for (const { work } of waiting) work(null);
	return waiting.length;
}

/** Hold every idle run (`true`), or let them go (`false`): every run waiting then, its idle moment come or not, runs
 *  now. */
export function holdFolds(hold: boolean): void {
	held = hold;
	if (!hold) runIdleNow();
}
