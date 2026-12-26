import type { Table } from 'apache-arrow';
import { Rows } from '@workbench/arrow/rows';
import type { Answer } from './answer.ts';

/** An Arrow answer of the app's: the table, or what fetches it, given up when `signal` is. */
export type Source = Table | ((signal: AbortSignal) => Promise<Table>);

/** Why an app's read failed, in the words it threw, with the HTTP `status` it gave the error where it gave one. */
export function refused(error: unknown): Answer<never> {
	const status = (error as { status?: unknown } | null)?.status;
	return {
		ok: false,
		status: typeof status === 'number' ? status : 0,
		detail: error instanceof Error ? error.message : String(error),
	};
}

/** What `made` makes of a table; `lacking` says of one it makes nothing of. */
const read = <T>(table: Table, made: (rows: Rows) => T | null, lacking: string): Answer<T> => {
	const data = made(new Rows(table));
	return data === null ? { ok: false, status: 502, detail: lacking } : { ok: true, data };
};

/**
 * What the app's `source` answers, read again when that changes, when another recording is asked for (`source` reads which)
 * and on `again`: undefined while it is on its way. An answer to an earlier ask is dropped, and so is one that comes after
 * the component has gone. Called while a component is being set up.
 */
export function reading<T>(
	source: () => Source | null | undefined,
	made: (rows: Rows) => T | null,
	lacking: string,
): { readonly current: Answer<T> | undefined; again: () => void } {
	let current = $state.raw<Answer<T> | undefined>();
	let asks = $state(0);
	$effect(() => {
		void asks;
		current = undefined;
		const from = source();
		if (!from) return;
		if (typeof from !== 'function') {
			current = read(from, made, lacking);
			return;
		}
		const ask = new AbortController();
		const settle = (answer: () => Answer<T>): void => {
			if (!ask.signal.aborted) current = answer();
		};
		from(ask.signal).then(
			(table) => settle(() => read(table, made, lacking)),
			(error: unknown) => settle(() => refused(error)),
		);
		return () => ask.abort();
	});
	return {
		get current() {
			return current;
		},
		again: () => (asks += 1),
	};
}
