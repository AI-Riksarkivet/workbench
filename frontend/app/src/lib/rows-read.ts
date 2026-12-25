/**
 * How many rows of a label table the canvas reads to bring what it shows up to date, the annotation layer to draw them
 * and the panels to project them (`#lib/labels/annotation-rows.ts`), and how many times the panels' list of rows is
 * built (`CanvasController.rows`), told to the probes the browser suite installs (`#lib/media/image/test-hooks.ts`), so
 * the suite holds a shape drawn or edited on a table of thousands to the rows it changed, and an action over thousands
 * of shapes to a list built once rather than once per shape. With no probe installed, nothing is counted.
 */

let probe: ((rows: number) => void) | null = null;
let listed: (() => void) | null = null;

/** `rows` rows were read. */
export function rowsRead(rows: number): void {
	probe?.(rows);
}

/** Install the probe told of every read. */
export function probeRowsRead(next: (rows: number) => void): void {
	probe = next;
}

/** The panels' list of rows was built. */
export function rowsListed(): void {
	listed?.();
}

/** Install the probe told of every build of the list. */
export function probeRowsListed(next: () => void): void {
	listed = next;
}
