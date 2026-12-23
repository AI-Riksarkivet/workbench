/** The queries a person ran on a dataset, as their browser keeps them: what was asked and how it ended, never its rows
 *  (`./past.svelte.ts` holds them). Pure. */
import * as v from 'valibot';
import { AskedSchema, type Asked } from '#lib/api/query.api.ts';

const PastSchema = v.object({
	asked: AskedSchema,
	/** When it ended, by the browser's clock. */
	at: v.number(),
	ended: v.picklist(['answered', 'failed', 'cancelled']),
	ms: v.number(),
	/** How many rows it answered; null where it answered none. */
	rows: v.nullable(v.number()),
});
export type PastQuery = Readonly<v.InferOutput<typeof PastSchema>>;

/** The most kept of one dataset: how many, and the characters they are written in. */
export const MOST_PAST = 50;
export const MOST_KEPT = 32_768;

/** What tells a query from another: its words, and its values, by their names whatever their case. */
const identity = ({ language, text, parameters }: Asked): string =>
	JSON.stringify([
		language,
		text,
		Object.entries(parameters)
			.map(([name, { type, value }]) => [name.toLowerCase(), type, value])
			.sort(([a = ''], [b = '']) => (a < b ? -1 : 1)),
	]);
export const sameQuery = (a: Asked, b: Asked): boolean => identity(a) === identity(b);

/** `past` with `run` before the others: its query's last run goes, and so does what is past the bounds. */
export function withRun(past: readonly PastQuery[], run: PastQuery): PastQuery[] {
	let room = MOST_KEPT;
	return [run, ...past.filter(({ asked }) => !sameQuery(asked, run.asked))]
		.filter((each) => {
			const size = JSON.stringify(each).length;
			if (size > room) return false;
			room -= size;
			return true;
		})
		.slice(0, MOST_PAST);
}

/** What was kept, whatever that is: each entry that reads as a past query. */
export const pastOf = (kept: unknown): PastQuery[] =>
	Array.isArray(kept)
		? kept.flatMap((each) => {
				const read = v.safeParse(PastSchema, each);
				return read.success ? [read.output] : [];
			})
		: [];
