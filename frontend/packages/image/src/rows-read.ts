/**
 * How many rows of a label table are read to bring what a page shows up to date, by the layer that draws them and by
 * whatever of the app's reads the same table beside it, told to the probe a browser suite installs (`test-hooks.ts`), so
 * the suite holds a shape drawn or edited on a table of thousands to the rows it changed. With no probe installed,
 * nothing is counted.
 */

let probe: ((rows: number) => void) | null = null;

/** `rows` rows were read. */
export function rowsRead(rows: number): void {
	probe?.(rows);
}

/** Install the probe told of every read. */
export function probeRowsRead(next: (rows: number) => void): void {
	probe = next;
}
