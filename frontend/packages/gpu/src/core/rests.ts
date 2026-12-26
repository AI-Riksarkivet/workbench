/** What is told that a canvas's view came to rest and the work it leaves to a rest was done: nothing, until a suite's
 *  hooks listen (`test-hooks.ts`). */
let heard: (() => void) | null = null;

export function listenForRests(listener: () => void): void {
	heard = listener;
}

/** A view came to rest and its rest's work was done. */
export function rested(): void {
	heard?.();
}
