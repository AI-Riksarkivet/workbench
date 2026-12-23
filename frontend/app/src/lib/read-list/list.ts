/**
 * The tab's reads as the Load times panel lists them: newest first, the reads one gesture made together (a map's
 * chunks) as one, each worded for a person. Pure: what it is given is `#lib/api/read-log.svelte.ts`'s.
 */
import type { AnsweredFrom, LoggedRead, ReadState } from '#lib/api/read-log.svelte.ts';
import { doorOf, type Door, type ShownIn } from './doors.ts';

/** Reads of one family sent within this of the last one's end are one gesture's. */
const TOGETHER_MS = 1000;

export interface Listed {
	/** The first read's id: a listed gesture is the same one as more of its reads arrive. */
	id: number;
	door: Door;
	reads: readonly LoggedRead[];
	at: number;
	state: ReadState;
	/** From the first one sent to the last one read; null while any runs. */
	ms: number | null;
	/** How much of it the services said they took (the longest of several, which are asked together); null where none
	 *  said. */
	serviceMs: number | null;
	tables: readonly { table: string; version: number }[];
	moreTables: number;
	asked: string | null;
	columns: readonly string[];
	moreColumns: number;
	rows: number | null;
	/** What the services read of their stores; null where any of them could not tell. */
	bytes: number | null;
	/** Whether any of it says what it read (a refused read, or one of no table, does not). */
	said: boolean;
	from: AnsweredFrom;
	/** What reading a kept or browser-held answer cost when it was read. */
	original: { ms: number; bytes: number | null } | null;
	cut: readonly { bound: string; value: string }[];
	/** How many times a read of it was sent again. */
	resent: number;
	why: string | null;
}

const end = (read: LoggedRead): number =>
	read.ms === null ? Number.POSITIVE_INFINITY : read.started + read.ms;

const unique = <T>(items: readonly T[], key: (item: T) => string): T[] => [
	...new Map(items.map((item) => [key(item), item])).values(),
];

/** The sum of what each says, or null where any says nothing. */
function sum(values: readonly (number | null | undefined)[]): number | null {
	let total = 0;
	for (const value of values) {
		if (value === null || value === undefined) return null;
		total += value;
	}
	return values.length === 0 ? null : total;
}

/** A phrase as a line begins with it. */
function sentence(phrase: string | undefined): string | null {
	return phrase === undefined ? null : phrase.charAt(0).toUpperCase() + phrase.slice(1);
}

function stateOf(reads: readonly LoggedRead[]): ReadState {
	for (const state of ['running', 'failed', 'answered'] as const)
		if (reads.some((read) => read.state === state)) return state;
	return 'stopped';
}

/** What an answer that was not read now had cost when it was: the pod's word for a kept one, the copy's own summary for
 *  one the browser held. */
function originalOf(read: LoggedRead): { ms: number; bytes: number | null } | null {
	const said = read.summary;
	if (said === null || read.from === 'read') return null;
	const cost = said.kept ?? (read.from === 'browser' ? said : null);
	return cost === null ? null : { ms: cost.ms, bytes: cost.bytes ?? null };
}

function listed(door: Door, reads: readonly LoggedRead[]): Listed {
	const first = reads[0]!;
	const said = reads.flatMap((read) => (read.summary === null ? [] : [read.summary]));
	const state = stateOf(reads);
	const answered = reads.filter((read) => read.state === 'answered');
	// The rows of a family are its parts', not those of the list that finds them.
	const counted = reads.filter(
		(read) => reads.length === 1 || doorOf(read.path).each !== undefined,
	);
	const from = answered.some((read) => read.from === 'read')
		? 'read'
		: answered.some((read) => read.from === 'kept')
			? 'kept'
			: (answered[0]?.from ?? 'read');
	const originals = answered.flatMap((read) => originalOf(read) ?? []);
	return {
		id: first.id,
		door,
		reads,
		at: first.at,
		state,
		ms: state === 'running' ? null : Math.max(...reads.map(end)) - first.started,
		serviceMs:
			said.length === 0
				? null
				: Math.max(
						...answered.map((read) => (read.from === 'browser' ? 0 : (read.summary?.ms ?? 0))),
					),
		tables: unique(
			said.flatMap((s) => s.tables),
			(t) => `${t.table}@${t.version}`,
		),
		moreTables: Math.max(0, ...said.map((s) => s.more_tables)),
		asked: sentence(said.find((s) => s.asked !== undefined)?.asked),
		columns: unique(
			said.flatMap((s) => s.columns),
			(c) => c,
		),
		moreColumns: Math.max(0, ...said.map((s) => s.more_columns)),
		rows: sum(counted.map((read) => read.summary?.rows)),
		bytes: sum(answered.map((read) => (read.from === 'browser' ? 0 : read.summary?.bytes))),
		said: said.length > 0,
		from,
		original:
			from === 'read' || originals.length === 0
				? null
				: { ms: sum(originals.map((o) => o.ms))!, bytes: sum(originals.map((o) => o.bytes)) },
		cut: unique(
			said.flatMap((s) => s.cut),
			(c) => `${c.bound} ${c.value}`,
		),
		resent: reads.reduce((n, read) => n + read.resent, 0),
		why: sentence(reads.find((read) => read.why !== null)?.why ?? undefined),
	};
}

/** `reads` (oldest first) as they are listed: newest first, a family's reads sent together as one. */
export function listReads(reads: readonly LoggedRead[]): Listed[] {
	const groups: { door: Door; reads: LoggedRead[]; until: number }[] = [];
	for (const read of reads) {
		const door = doorOf(read.path);
		const last =
			door.family === undefined
				? undefined
				: groups.findLast(
						(g) => g.door.family === door.family && g.reads[0]!.dataset === read.dataset,
					);
		if (last !== undefined && read.started <= last.until + TOGETHER_MS) {
			last.reads.push(read);
			last.until = Math.max(last.until, end(read));
		} else groups.push({ door, reads: [read], until: end(read) });
	}
	return groups.map((g) => listed(g.door, g.reads)).reverse();
}

/** The panels `items` were read for, with how many each, in the panels' own order. */
export function byPlace(items: readonly Listed[], order: readonly ShownIn[]): [ShownIn, number][] {
	return order.flatMap((place): [ShownIn, number][] => {
		const n = items.filter((item) => item.door.shownIn === place).length;
		return n === 0 ? [] : [[place, n]];
	});
}

const UNITS = ['bytes', 'KB', 'MB', 'GB'] as const;

/** Bytes as a person reads them: "0 bytes", "14 KB", "1.2 MB". */
export function bytesText(bytes: number): string {
	let value = bytes;
	let unit = 0;
	while (value >= 1000 && unit < UNITS.length - 1) {
		value /= 1024;
		unit++;
	}
	if (unit === 0) return value === 1 ? '1 byte' : `${value} bytes`;
	return `${value < 9.95 ? value.toFixed(1) : Math.round(value)} ${UNITS[unit]}`;
}

/** A table as the list names it: its own name, without the dataset's, which its whole name (the tooltip) gives. */
export const tableName = (qualified: string): string => qualified.split(/[~$]/).at(-1) ?? qualified;

/** How many parts a gesture's reads are ("24 chunks"), or null for one read. */
export function partsText(item: Listed): string | null {
	if (item.reads.length < 2) return null;
	const each = new Map<string, number>();
	for (const read of item.reads) {
		const word = doorOf(read.path).each;
		if (word !== undefined) each.set(word, (each.get(word) ?? 0) + 1);
	}
	return [...each]
		.map(([word, n]) => `${n.toLocaleString()} ${n === 1 ? word : `${word}s`}`)
		.join(', ');
}

/** The read the status bar tells of: the latest that has ended, of those the page made for the reader. */
export function lastRead(items: readonly Listed[]): Listed | null {
	return items.find((item) => item.door.quiet !== true && item.state !== 'running') ?? null;
}

/** Where an answer came from, in a word or two beside its bytes. */
export function fromText(item: Listed): string {
	if (item.from === 'kept') return 'Kept answer';
	if (item.from === 'browser') return 'Browser’s copy';
	return item.bytes === null ? 'Not known' : bytesText(item.bytes);
}

/** That a read was asked more than once, in words, or null. */
export function againText(item: Listed): string | null {
	if (item.resent === 0) return null;
	return `sent again ${item.resent === 1 ? 'once' : `${item.resent} times`}, the time the whole wait`;
}

/** `items` as plain text, newest first, for a message or an issue: what the list shows, and nothing of who read. */
export function readsAsText(items: readonly Listed[], time: (at: number) => string): string {
	return items
		.map((item) => {
			const parts = partsText(item);
			const facts = [
				time(item.at),
				parts === null ? item.door.name : `${item.door.name} (${parts})`,
				item.ms === null ? 'running' : `${Math.round(item.ms)} ms`,
				...(item.state === 'failed' ? [`failed: ${item.why ?? 'no answer'}`] : []),
				...(item.state === 'stopped' ? [item.why?.toLowerCase() ?? 'given up by the page'] : []),
				...(item.rows === null ? [] : [`${item.rows.toLocaleString('en-GB')} rows`]),
				...(item.said
					? [
							item.from === 'read' && item.bytes !== null
								? `fetched ${bytesText(item.bytes)}`
								: fromText(item).toLowerCase(),
						]
					: []),
			];
			const more = [
				item.asked,
				item.tables.map((t) => `${t.table} v${t.version}`).join(', '),
				againText(item),
				item.cut.map((c) => `cut: ${c.bound}, ${c.value}`).join('; '),
			].filter((line) => line);
			return [facts.join('  '), ...more.map((line) => `    ${line}`)].join('\n');
		})
		.join('\n');
}
