/**
 * How many times the labeling canvas builds its panels' list of rows (`CanvasController.rows`), told to the browser
 * suite, so it holds an action over thousands of shapes to a list built once rather than once per shape. In a build for
 * the suite or for development `hooks.client.ts` installs the count, `__workbenchRowsListed()`; in any other nothing is
 * counted.
 */

let listed: (() => void) | null = null;

/** The panels' list of rows was built. */
export function rowsListed(): void {
	listed?.();
}

export function installTestHooks(): void {
	let count = 0;
	listed = () => {
		count += 1;
	};
	Object.assign(globalThis, { __workbenchRowsListed: () => count });
}
