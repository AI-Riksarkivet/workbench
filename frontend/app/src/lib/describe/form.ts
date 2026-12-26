/**
 * The description of a dataset as a person fills it in, from the suggestion the viewer answers
 * (`#lib/api/descriptors.api.ts`) and the answers they gave so far: each role as a field, asked, suggested or stated by
 * the tables, with the table and columns it takes and those it could (`Place`), so it is drawn and picked where the
 * tables are (`./RolesPane.svelte`, `./draft.ts`); which required choices remain; and the request body a save sends.
 *
 * The answers are kept as the annotator's door reads them (`workbench.lancekit.declaring`): keyed by the choice's path,
 * a path left out keeps what the suggestion filled in, and null leaves an optional role out. Choosing another document
 * table, row table or score column swaps in that candidate's own dependent roles, so the answers given to the
 * roles of the one left behind are dropped (the door refuses an answer to a role of an option nobody chose). What is
 * required is what the door refuses without: the row table, its key, the model behind a chosen score column or the
 * vectors rows are compared by, and a title (the row's or the document's) where a column could be one. What else the
 * tables hold (the frames, word alignments, speaker turns, a topic tree, a knowledge graph) is a group of its own,
 * whatever each one's state.
 *
 * A candidate that would make the descriptor name a table the reader may not write (the annotator's standing,
 * `writable`) is not offered: it is listed as unavailable with why, a role it filled in is left out (or, where required,
 * left for the person), an atlas on such a table is left out, and the save sends those leavings-out, so a save of the
 * form names only tables the reader may write, as the door judges it.
 *
 * Pure, so every rule is testable without a browser.
 */
import type {
	Answers,
	AnswerValue,
	ChoiceState,
	DocumentOption,
	FrameOption,
	MetadataField,
	Reason,
	ScoreOption,
	SearchOption,
	Suggestion,
} from '#lib/api/descriptors.api.ts';
import type { Faults, GraphDecl } from '@workbench/explorer-api/descriptor';
import { humanize } from '#lib/words.ts';
import { unfinished } from './graph-form.ts';

/** Each rule a suggestion names, as the sentence the form shows beside the choice it gave. */
const REASON_TEXT: Readonly<Record<Reason, string>> = {
	descriptor: 'The description in place names it.',
	'full-text-index': 'A full-text index is built on it.',
	'filter-index':
		'A filter index (BTree or Bitmap) is built on them; any other column offered filters as well, if more slowly.',
	'filter-columns':
		'No filter index is built: any of these columns can filter the rows, which to offer is yours to say.',
	'primary-key': 'The table was created with it as its primary key.',
	'blob-column': 'The one column of blobs outside the frames.',
	'mime-column-name': 'Named after the column it gives the type of.',
	'mime-column-beside':
		'The one media type column beside the one blob column no other is named after.',
	'mime-sample': 'The media types read from a sample of the rows name this kind.',
	'no-mime-sample': 'No media type column to read a sample from: every kind is offered.',
	'thumbnail-name': 'A column of pictures named as a thumbnail.',
	'frame-index-column': 'A blob beside a frame index column.',
	'full-text-tables': 'The tables a full-text index makes searchable.',
	'vector-tables': 'The tables a vector index makes searchable.',
	'every-table': 'No table carries an index, so every table is offered.',
	'id-column-name': 'Columns named as ids.',
	'key-columns': 'No column is named as an id, so every text and whole-number column is offered.',
	'shared-id-column': 'An id column named alike in the row table and the document table.',
	'start-end-names': 'Two number columns named as a start and an end.',
	'full-text-column': 'The column the full-text index is built on.',
	'written-columns':
		'No one text column is indexed for search: which of them holds the text an item is read by is yours to say.',
	'text-columns':
		'No table says which column names it, and one may be a body: choose it from the text columns.',
	'detail-columns':
		'The columns whose values fit on one line: which ones are shown beside it is yours to say.',
	'alignment-sample': 'A sample of its values reads as timed segments, each with its words.',
	'turn-columns':
		'A table with the speaker turns’ columns, of the types the speakers’ timeline reads.',
	'topic-tree-columns': 'A JSON column beside a topic tree’s layer and chunk counts.',
	'graph-tables':
		'An entities, chunks, mentions and relationships table of one prefix, each with the columns the graph reads.',
	'keys-named':
		'Tables with a key of their own, and columns of other tables named after those keys. Whether they make a graph is yours to say.',
	'embedding-functions-hint': 'LanceDB’s embedding functions name it.',
	'vector-columns': 'The vector columns.',
	'only-a-person-knows': 'No table says which model made it: only you or its writer know.',
	'several-key-columns':
		'Its table holds several key columns, so its rows may be parts of a document rather than documents.',
	'not-media-types': 'A sample of its values does not read as media types.',
	'not-an-image': 'A sample of its values does not name an image.',
	'integer-span':
		'Two whole-number columns named as a start and an end: offsets, frames or milliseconds as likely as seconds.',
	'unrelated-key': 'A key both tables hold, but whose name points at no document table.',
	'time-base-names':
		'Two int32 columns named as a time base’s numerator and denominator: one frame or sample lasts their quotient in seconds.',
	'int32-pairs':
		'No two int32 columns are named as a time base: which two hold one frame’s or sample’s length in seconds is yours to say.',
	'score-column-name':
		'A number column named as a score or confidence: whether a model wrote it is yours to say.',
	'point-names': 'Two number columns named as a point’s x and y.',
	'cluster-name': 'A whole-number column named as the points’ cluster.',
	'number-columns':
		'No one pair of number columns is named as a point’s x and y: which two place an item is yours to say.',
	'whole-number-columns':
		'The whole-number columns: whether one of them groups the points is yours to say.',
	'own-score-column':
		'This table has a column of its own called _score, the name Lance gives the score it ranks rows by, so its words cannot be searched.',
	'own-distance-column':
		'These tables have a column of their own called _distance, the name Lance gives the distance it ranks rows by, so their vectors cannot be compared.',
};

/** The option that leaves an optional role out (null on the wire): no column is named so. */
export const LEAVE_OUT = '∅';

/** Where a role sits: a column of a table, or the table itself (`column` null). */
export interface Place {
	table: string;
	column: string | null;
}

export interface Option {
	value: string;
	label: string;
	/** The table or columns picking it names; none for what no table holds (the kind of media, leaving a role out). */
	places: Place[];
}

/** A candidate the reader may not pick, and why. */
export interface Unavailable {
	label: string;
	reason: string;
}

/** Which tables the reader may write, by name (the standing's `writable`); null where every table may be named. */
export type Writable = Readonly<Record<string, boolean>> | null;

const mayWrite = (writable: Writable, table: string): boolean =>
	writable === null || writable[table] === true;
const notYours = (table: string): string => `You may not write ${table}, which it would name.`;

interface Base {
	/** The choice's path, as the door keys its answer. */
	path: string;
	title: string;
	state: ChoiceState;
	/** The sentence for the rule that gave it, or null for a role nothing fits. */
	reason: string | null;
	/** What it names now, answered, filled in or stated. */
	places: Place[];
	/** The suggestion filled it in from the tables and the person has not answered it: theirs to confirm or change. What
	 *  a pipeline's stamp names is not in question so. */
	pending: boolean;
}

/** One choice as the form draws it. */
export type Field =
	| (Base & {
			kind: 'one';
			options: Option[];
			unavailable: Unavailable[];
			value: string | null;
			required: boolean;
			/** The value the suggestion filled in names a table the reader may not write: the save leaves it out. */
			forcedOut: boolean;
	  })
	| (Base & {
			kind: 'many';
			options: Option[];
			value: string[];
			required: boolean;
			/** The label each ticked column is shown with, where the field's columns carry one (the details): the person's
			 *  own, else the column's name in words. */
			labels: Record<string, string> | null;
	  })
	| (Base & {
			kind: 'model';
			value: string;
			required: boolean;
			/** Why a required model is asked for, while it is not named. */
			note: string | null;
	  })
	| (Base & {
			kind: 'graph';
			/** The graph as stated or filled in, or null for none. */
			value: GraphDecl | null;
			/** What the tables suggest, to start from. */
			options: GraphDecl[];
			/** The value the suggestion filled in names a table the reader may not write: the save leaves it out. */
			forcedOut: boolean;
	  })
	| (Base & { kind: 'fact'; text: string; by: 'lance' | 'descriptor' | null });

export interface DescribeForm {
	/** Every role the suggestion and the answers bring, in the form's order. */
	fields: Field[];
	/** The required choices still without an answer: the role to answer, and what is asked. */
	missing: { path: string; title: string }[];
	/** Why the reader cannot describe the dataset at all, when every table its items could be is one they may not write. */
	blocked: string | null;
	/** By role, what it was answered that the tables offer no more: a save leaves it out. */
	dropped: Record<string, string[]>;
}

/** A choice of the suggestion, whatever its value's type. */
interface AnyChoice<T> {
	state: ChoiceState;
	value: T | null;
	candidates: T[];
	stated_by: 'lance' | 'descriptor' | null;
	reason: Reason | null;
}

const pendingAt = (
	path: string,
	choice: { state: ChoiceState; reason: Reason | null },
	answers: Answers,
): boolean => choice.state === 'suggested' && choice.reason !== 'descriptor' && !(path in answers);

interface AnyListChoice<T> {
	state: ChoiceState;
	value: T[] | null;
	candidates: string[];
	stated_by: 'lance' | 'descriptor' | null;
	reason: Reason | null;
}

const reasonOf = (reason: Reason | null): string | null =>
	reason === null ? null : REASON_TEXT[reason];

const fact = (
	path: string,
	title: string,
	state: ChoiceState,
	text: string,
	reason: Reason | null,
	by: 'lance' | 'descriptor' | null,
	places: Place[] = [],
): Field => ({
	path,
	title,
	state,
	kind: 'fact',
	text,
	by,
	places,
	pending: false,
	reason: reasonOf(reason),
});

const NOTHING_FITS = 'Nothing in the tables fits';

/** The key a candidate is answered by, and how the form shows it. */
interface Keyed<T> {
	key: (value: T) => string;
	label: (value: T) => string;
	/** The table a candidate makes the descriptor name, where it names one of its own. */
	table?: (value: T) => string;
	/** Where a candidate sits. */
	places?: (value: T) => Place[];
}

const columnsOf = (table: string, ...columns: string[]): Place[] =>
	columns.map((column) => ({ table, column }));

const plainKey: Keyed<string> = { key: (s) => s, label: (s) => s };
/** A column of `table`, a table another role already names. */
const inTable = (table: string): Keyed<string> => ({
	...plainKey,
	places: (column) => columnsOf(table, column),
});
/** A table. */
const tableKey: Keyed<string> = {
	...plainKey,
	table: (s) => s,
	places: (table) => [{ table, column: null }],
};
/** A `<table>.<column>` candidate, which names its table. */
const columnKey: Keyed<string> = {
	...plainKey,
	table: (s) => s.split('.')[0] ?? s,
	places: (s) => columnsOf(s.split('.')[0] ?? s, s.slice(s.indexOf('.') + 1)),
};
const documentKey: Keyed<DocumentOption> = {
	key: (d) => `${d.table}.${d.media_blob}`,
	label: (d) => `${d.table}.${d.media_blob}`,
	table: (d) => d.table,
	places: (d) => columnsOf(d.table, d.media_blob),
};
const frameKey: Keyed<FrameOption> = {
	key: (f) => `${f.table}.${f.picture}`,
	label: (f) => `${f.table}.${f.picture}`,
	table: (f) => f.table,
	places: (f) => columnsOf(f.table, f.picture),
};
const searchKey: Keyed<SearchOption> = {
	key: (s) => s.row_table,
	label: (s) => s.row_table,
	table: (s) => s.row_table,
	places: (s) => [{ table: s.row_table, column: null }],
};
const scoreKey: Keyed<ScoreOption> = {
	key: (s) => `${s.table}.${s.column}`,
	label: (s) => `${s.table}.${s.column}`,
	table: (s) => s.table,
	places: (s) => columnsOf(s.table, s.column),
};
const ftsKey: Keyed<{ table: string; column: string }> = {
	key: (f) => f.column,
	label: (f) => f.column,
	places: (f) => columnsOf(f.table, f.column),
};
/** A span is answered by `[start, end]`; its option's value is that list written as JSON. */
const spanIn = (table: string): Keyed<{ start: string; end: string }> => ({
	key: (t) => JSON.stringify([t.start, t.end]),
	label: (t) => `${t.start} – ${t.end}`,
	places: (t) => columnsOf(table, t.start, t.end),
});

/** A time base is answered by `[num, den]`, as a span is; its option's value is that list written as JSON. */
const timeBaseIn = (table: string): Keyed<{ num: string; den: string }> => ({
	key: (b) => JSON.stringify([b.num, b.den]),
	label: (b) => `${b.num} / ${b.den}`,
	places: (b) => columnsOf(table, b.num, b.den),
});

/** What a documents table with no column pair for a time base says: a label's time on its recordings or films counts
 *  in one, which only the pipeline that writes the dataset knows. */
export const NO_TIME_BASE =
	'No two int32 columns hold a frame or sample rate: the pipeline that writes this dataset must add them (one frame’s or sample’s length in seconds, as a numerator and a denominator) before a label on its recordings or films can be timed.';

/** The option a wire answer picks (a span's list is written back as its JSON). */
function optionOf(answer: AnswerValue): string | null {
	if (answer === null) return LEAVE_OUT;
	if (typeof answer === 'string') return answer;
	return JSON.stringify(answer);
}

/** Whether the reader may pick `value`: it names no table, or one they may write. */
const available = <T>(keyed: Keyed<T>, value: T, writable: Writable): boolean =>
	keyed.table === undefined || mayWrite(writable, keyed.table(value));

/** A single choice as a field: read-only where stated or absent, else picked from its candidates. */
function one<T>(
	path: string,
	title: string,
	choice: AnyChoice<T>,
	keyed: Keyed<T>,
	answers: Answers,
	writable: Writable,
	required = false,
): Field {
	if (choice.state === 'stated' || choice.state === 'absent')
		return fact(
			path,
			title,
			choice.state,
			choice.value === null ? NOTHING_FITS : keyed.label(choice.value),
			choice.reason,
			choice.stated_by,
			choice.value === null ? [] : (keyed.places?.(choice.value) ?? []),
		);
	const offered = [...(choice.value === null ? [] : [choice.value]), ...choice.candidates];
	const options: Option[] = offered
		.filter((c) => available(keyed, c, writable))
		.map((c) => ({ value: keyed.key(c), label: keyed.label(c), places: keyed.places?.(c) ?? [] }));
	const unavailable = offered
		.filter((c) => !available(keyed, c, writable))
		.map((c) => ({ label: keyed.label(c), reason: notYours(keyed.table?.(c) ?? '') }));
	if (!required) options.push({ value: LEAVE_OUT, label: 'Leave it out', places: [] });
	const filled = choice.value !== null && !(path in answers);
	const forcedOut = filled && choice.value !== null && !available(keyed, choice.value, writable);
	const value =
		path in answers
			? optionOf(answers[path] ?? null)
			: choice.value === null
				? null
				: forcedOut
					? required
						? null
						: LEAVE_OUT
					: keyed.key(choice.value);
	return {
		path,
		title,
		state: choice.state,
		kind: 'one',
		options,
		unavailable,
		value,
		required,
		forcedOut,
		places: options.find((o) => o.value === value)?.places ?? [],
		pending: pendingAt(path, choice, answers),
		reason: reasonOf(choice.reason),
	};
}

const fieldName = (value: string | MetadataField): string =>
	typeof value === 'string' ? value : value.field;

/** Whether a field's columns are shown with a label each: the details beside a row or a document. */
const labelled = (path: string): boolean => path.endsWith('.metadata');

/** The tables a graph is read from, each once. */
const graphTables = ({ nodes, relationships }: GraphDecl): string[] => [
	...new Set([...nodes, ...relationships].map(({ table }) => table)),
];

/** The graph as a field: stated whole, for the tables suggest one at most and never all there is to say of it, so it can
 *  be stated where they suggest none. */
function graphField(choice: AnyChoice<GraphDecl>, answers: Answers, writable: Writable): Field {
	const path = 'graph';
	const may = (graph: GraphDecl): boolean =>
		graphTables(graph).every((table) => mayWrite(writable, table));
	const answered = answers[path];
	const forcedOut = !(path in answers) && choice.value !== null && !may(choice.value);
	const value =
		path in answers
			? typeof answered === 'object' && answered !== null && !Array.isArray(answered)
				? answered
				: null
			: forcedOut
				? null
				: choice.value;
	return {
		path,
		title: 'Knowledge graph',
		state: choice.state,
		kind: 'graph',
		value,
		options: [...(choice.value === null ? [] : [choice.value]), ...choice.candidates]
			.filter(may)
			.filter((g, i, all) => all.findIndex((o) => JSON.stringify(o) === JSON.stringify(g)) === i),
		forcedOut,
		places: value === null ? [] : graphTables(value).map((table) => ({ table, column: null })),
		pending: pendingAt(path, choice, answers) && !forcedOut,
		reason: reasonOf(choice.reason),
	};
}

/** A choice of columns as a field: read-only where stated or absent, else ticked among its candidates. */
function many(
	path: string,
	title: string,
	choice: AnyListChoice<string | MetadataField>,
	table: string,
	answers: Answers,
	required = false,
): Field {
	const value = choice.value ?? [];
	if (choice.state === 'stated' || choice.state === 'absent')
		return fact(
			path,
			title,
			choice.state,
			value.length === 0 ? NOTHING_FITS : value.map(fieldName).join(', '),
			choice.reason,
			choice.stated_by,
			columnsOf(table, ...value.map(fieldName)),
		);
	const answer = answers[path];
	const picked: (string | MetadataField)[] =
		path in answers ? (Array.isArray(answer) ? answer : []) : value;
	const options = [...new Set([...choice.candidates, ...value.map(fieldName)])].map((c) => ({
		value: c,
		label: c,
		places: columnsOf(table, c),
	}));
	return {
		path,
		title,
		state: choice.state,
		kind: 'many',
		options,
		value: picked.map(fieldName),
		required,
		labels: labelled(path)
			? Object.fromEntries(
					picked.map((p) => (typeof p === 'string' ? [p, humanize(p)] : [p.field, p.label])),
				)
			: null,
		places: columnsOf(table, ...picked.map(fieldName)),
		pending: pendingAt(path, choice, answers),
		reason: reasonOf(choice.reason),
	};
}

/** A model: no table states it, so it is the person's own words. */
function model(
	path: string,
	title: string,
	choice: AnyChoice<string>,
	answers: Answers,
	required = false,
	why: string | null = null,
): Field {
	if (choice.state === 'stated' || choice.state === 'absent')
		return fact(
			path,
			title,
			choice.state,
			choice.value ?? 'Not named',
			choice.reason,
			choice.stated_by,
		);
	const answer = answers[path];
	const value = path in answers ? (typeof answer === 'string' ? answer : '') : (choice.value ?? '');
	return {
		path,
		title,
		state: choice.state,
		kind: 'model',
		value,
		required,
		note: required && value.trim() === '' ? why : null,
		places: [],
		pending: false,
		reason: reasonOf(choice.reason),
	};
}

/** The candidate a choice takes: the answer's, the value filled in where it is not answered (when the reader may pick
 *  it), or none. */
function chosen<T>(
	path: string,
	choice: AnyChoice<T>,
	keyed: Keyed<T>,
	answers: Answers,
	writable: Writable,
): T | null {
	if (!(path in answers))
		return choice.value !== null && available(keyed, choice.value, writable) ? choice.value : null;
	const answer = answers[path];
	if (typeof answer !== 'string') return null;
	return (
		[...choice.candidates, ...(choice.value === null ? [] : [choice.value])].find(
			(c) => keyed.key(c) === answer,
		) ?? null
	);
}

/** Every field the suggestion and the answers give, in the form's order. */
function fields(suggestion: Suggestion, answers: Answers, writable: Writable): Field[] {
	const out: Field[] = [];
	const document = chosen('document', suggestion.document, documentKey, answers, writable);
	out.push(one('document', 'Media', suggestion.document, documentKey, answers, writable));
	if (document !== null) {
		out.push(
			one('document.kind', 'Kind of media', document.kind, plainKey, answers, writable),
			one('document.mime', 'Media type', document.mime, inTable(document.table), answers, writable),
			one(
				'document.thumbnail',
				'Thumbnail',
				document.thumbnail,
				inTable(document.table),
				answers,
				writable,
			),
			one(
				'document.thumbnail_mime',
				'Thumbnail type',
				document.thumbnail_mime,
				inTable(document.table),
				answers,
				writable,
			),
		);
		// A time base is asked of a recording or a film, or while the kind is not chosen: a picture's labels hold no time.
		if (chosenKind(document, answers) !== 'image')
			out.push(
				document.time_base.state === 'absent'
					? fact('document.time_base', 'Frame or sample rate', 'absent', NO_TIME_BASE, null, null)
					: one(
							'document.time_base',
							'Frame or sample rate',
							document.time_base,
							timeBaseIn(document.table),
							answers,
							writable,
						),
			);
		out.push(
			many('document.title', 'Document title', document.title, document.table, answers),
			many('document.metadata', 'Document details', document.metadata, document.table, answers),
		);
	}
	const search = chosen('search', suggestion.search, searchKey, answers, writable);
	out.push(one('search', 'Table of items', suggestion.search, searchKey, answers, writable, true));
	if (search !== null) {
		out.push(
			one('search.fts', 'Searched text', search.fts, ftsKey, answers, writable),
			many('search.filterable', 'Filters', search.filterable, search.row_table, answers),
			many('search.key_fields', 'Item key', search.key_fields, search.row_table, answers, true),
			one(
				'search.doc_key',
				'Names its document',
				search.doc_key,
				inTable(search.row_table),
				answers,
				writable,
			),
			one('search.time', 'Start and end', search.time, spanIn(search.row_table), answers, writable),
			one('search.body', 'Body text', search.body, inTable(search.row_table), answers, writable),
			many('search.title', 'Item title', search.title, search.row_table, answers),
			one(
				'search.caption',
				'Caption',
				search.caption,
				inTable(search.row_table),
				answers,
				writable,
			),
			many('search.metadata', 'Item details', search.metadata, search.row_table, answers),
			one(
				'search.alignments',
				'Word timings',
				search.alignments,
				inTable(search.row_table),
				answers,
				writable,
			),
			...placeFields(suggestion, search, answers, writable),
		);
		if (search.atlas_topics.state !== 'absent')
			out.push(many(TOPICS, 'Atlas topics', search.atlas_topics, search.row_table, answers));
	}
	const frames = chosen('frames', suggestion.frames, frameKey, answers, writable);
	out.push(one('frames', 'Frames', suggestion.frames, frameKey, answers, writable));
	if (frames !== null) {
		const beside = inTable(frames.table);
		out.push(
			one('frames.thumbnail', 'Frame thumbnail', frames.thumbnail, beside, answers, writable),
			one(
				'frames.thumbnail_mime',
				'Frame thumbnail type',
				frames.thumbnail_mime,
				beside,
				answers,
				writable,
			),
		);
	}
	out.push(
		one('diarization', 'Speaker turns', suggestion.diarization, tableKey, answers, writable),
		one('topics', 'Topic tree', suggestion.topics, columnKey, answers, writable),
		graphField(suggestion.graph, answers, writable),
	);
	const embeddings = chosen('embeddings', suggestion.embeddings, columnKey, answers, writable);
	out.push(
		one('embeddings', 'Compared vectors', suggestion.embeddings, columnKey, answers, writable),
	);
	for (const v of suggestion.vectors) {
		const name = `${v.table}.${v.column}`;
		const metric = v.metric === null ? '' : `, compared by ${v.metric}`;
		const source = v.source.value === null ? '' : `, embedding ${v.source.value}`;
		out.push(
			fact(
				`vectors.${name}`,
				name,
				'stated',
				`${v.dim} numbers${metric}${source}`,
				null,
				'lance',
				columnsOf(v.table, v.column),
			),
			// What sampling measures in the vectors rows are compared by records the model that made them.
			model(
				`vectors.${name}.model`,
				`Model behind ${name}`,
				v.model,
				answers,
				embeddings === name,
				EMBEDDINGS_NEED_A_MODEL,
			),
		);
	}
	const scores = chosen('scores', suggestion.scores, scoreKey, answers, writable);
	out.push(one('scores', 'Model confidence', suggestion.scores, scoreKey, answers, writable));
	if (scores !== null)
		out.push(
			model('scores.model', `Model behind ${scoreKey.label(scores)}`, scores.model, answers, true),
		);
	for (const { name, table, x, y, cluster } of suggestion.atlas) {
		const coloured = cluster === null ? '' : `, coloured by ${cluster}`;
		const columns = [x, y, ...(cluster === null ? [] : [cluster])];
		out.push(
			fact(
				`atlas.${name}`,
				`Atlas ${name}`,
				'stated',
				mayWrite(writable, table)
					? `${table}: ${x}, ${y}${coloured}`
					: `Left out: ${notYours(table)}`,
				null,
				null,
				mayWrite(writable, table) ? columnsOf(table, ...columns) : [],
			),
		);
	}
	return out;
}

/** The roles that place the items on an atlas of their own, named together or not at all. */
const PLACES = ['search.atlas_x', 'search.atlas_y'] as const;
const CLUSTER = 'search.atlas_cluster';
const TOPICS = 'search.atlas_topics';

/** The columns that place `search`'s items and group them. Where none could, that is said once, and not at all of a table
 *  whose atlas is found by its columns' names. */
function placeFields(
	suggestion: Suggestion,
	search: SearchOption,
	answers: Answers,
	writable: Writable,
): Field[] {
	const { row_table, atlas_x, atlas_y, atlas_cluster } = search;
	if ([atlas_x, atlas_y, atlas_cluster].every(({ state }) => state === 'absent'))
		return suggestion.atlas.some(({ table }) => table === row_table)
			? []
			: [fact(PLACES[0], 'Atlas', 'absent', NOTHING_FITS, null, null)];
	const field = (path: string, title: string, choice: AnyChoice<string>): Field =>
		one(path, title, choice, inTable(row_table), answers, writable);
	return [
		field(PLACES[0], 'Atlas x', atlas_x),
		field(PLACES[1], 'Atlas y', atlas_y),
		field(CLUSTER, 'Atlas cluster', atlas_cluster),
	];
}

/** What an atlas of the items still lacks, as the door refuses it: an x and a y are named together, by two columns, and
 *  a cluster or a topic only beside them. */
function unplaced(all: readonly Field[]): { path: string; title: string }[] {
	const column = (path: string): string | null =>
		all.find((field) => field.path === path)?.places[0]?.column ?? null;
	const [x, y] = PLACES.map(column);
	const placeable = all.some((field) => field.path === PLACES[0]);
	const grouped = column(CLUSTER) !== null || (placeable && column(TOPICS) !== null);
	if (x === null && y === null && !grouped) return [];
	if (x !== null && x === y)
		return [{ path: PLACES[1], title: 'Atlas y, a column other than its x' }];
	return [
		...(x === null ? [{ path: PLACES[0], title: 'Atlas x' }] : []),
		...(y === null ? [{ path: PLACES[1], title: 'Atlas y' }] : []),
	];
}

/** Why the model behind the vectors rows are compared by is required, said where a description (one saved before it
 *  was, too) names none: nothing is left out unless the person leaves it out. */
const EMBEDDINGS_NEED_A_MODEL =
	'Required: a novelty or a proposal sampling measures in these vectors records the model that made them, so one measured after the vectors are made again by another model is told apart. Name the model, or leave these vectors out under “The vectors rows are compared by”.';

/** Whether a required field still lacks an answer. */
function lacking(field: Field): boolean {
	// A description cannot do without its items and their key: where nothing fits one, it cannot be saved.
	if (field.kind === 'fact')
		return ['search', 'search.key_fields'].includes(field.path) && field.state === 'absent';
	// What of a graph is still to be said is named part by part (`unfinished`).
	if (field.kind === 'graph' || !field.required) return false;
	if (field.kind === 'one') return field.value === null || field.value === LEAVE_OUT;
	if (field.kind === 'many') return field.value.length === 0;
	return field.value.trim() === '';
}

/** What an item is called, while no title is named though a column could be one: the columns that could, as the door
 *  lists them when it refuses such a save (`workbench.lancekit.declaring`), the one read as the item itself not among
 *  them; null once one is named, or where no column could be. */
function untitled(all: readonly Field[]): { path: string; title: string } | null {
	const at = (path: string): Field | undefined => all.find((f) => f.path === path);
	const [row, document] = [at('search.title'), at('document.title')];
	const named = [row, document].some((f) =>
		f?.kind === 'many' ? f.value.length > 0 : f?.state === 'stated',
	);
	const offered = (f: Field | undefined): string[] =>
		f?.kind === 'many' ? f.options.map(({ value }) => value) : [];
	const body = at('search.body')?.places[0]?.column;
	const rows = offered(row).filter((column) => column !== body);
	const could = [...new Set([...rows, ...offered(document)])];
	return named || could.length === 0
		? null
		: {
				path: rows.length > 0 ? 'search.title' : 'document.title',
				title: `A title (${could.join(', ')} could be one)`,
			};
}

/** `answers` without those the tables offer no more, and what those named, by role. A role whose column or table is gone,
 *  or fits it no longer, is as one nobody answered, so a save sends what the form shows. A list keeps the columns that
 *  still fit, but for a key, which names a row only whole. */
function stillOffered(
	suggestion: Suggestion,
	answers: Answers,
	writable: Writable,
): { held: Answers; dropped: Record<string, string[]> } {
	const dropped: Record<string, string[]> = {};
	let held = answers;
	for (;;) {
		const unfit = fields(suggestion, held, writable).find((f) => unoffered(f, held).length > 0);
		if (unfit === undefined) return { held, dropped };
		const { path } = unfit;
		dropped[path] = unoffered(unfit, held);
		const fitting =
			unfit.kind === 'many' && !unfit.required
				? unfit.value.filter((column) => !dropped[path]?.includes(column))
				: [];
		held =
			fitting.length > 0 ? { ...held, [path]: columnsAnswer(unfit, fitting) } : without(held, path);
	}
}

/** What `field` was answered that is not among its options. */
function unoffered(field: Field, answers: Answers): string[] {
	const answered = answers[field.path] ?? null;
	if (answered === null || (field.kind !== 'one' && field.kind !== 'many')) return [];
	const offered = new Set(field.options.map(({ value }) => value));
	if (field.kind === 'many') return field.value.filter((column) => !offered.has(column));
	if (field.value !== null && offered.has(field.value)) return [];
	return [Array.isArray(answered) ? answered.join(' – ') : String(answered)];
}

/** The roles of the description in place its tables do not hold (`faults`) that `form` still names, `before` being the form
 *  before anything was answered: one stays until the reader names another column for it or empties it, and is kept as it
 *  was named by a save. A table made again is read as it is now by the save, so it is none. */
export function stillLost(form: DescribeForm, before: DescribeForm, faults: Faults): Faults {
	const at = (of: DescribeForm, path: string): Field | undefined =>
		of.fields.find((field) => field.path === path);
	const same = (a: Place, b: Place): boolean => a.table === b.table && a.column === b.column;
	return Object.fromEntries(
		Object.entries(faults).filter(([path, { columns, made_again }]) => {
			if (made_again) return false;
			const was = at(before, path);
			// What no role of the form stands for is the description's own, which a save keeps.
			if (was === undefined) return true;
			const now = at(form, path);
			if (now === undefined) return false;
			const named = was.places.filter((p) => p.column !== null && columns.includes(p.column));
			return named.length > 0
				? named.some((place) => now.places.some((p) => same(p, place)))
				: JSON.stringify(valueOf(now)) === JSON.stringify(valueOf(was));
		}),
	);
}

const valueOf = (field: Field): unknown => (field.kind === 'fact' ? field.text : field.value);

/** A description's roles as `answers` name them, to be read: what the tables offer now changes nothing of it. */
export const describedForm = (suggestion: Suggestion, answers: Answers): DescribeForm => ({
	fields: fields(suggestion, answers, null),
	missing: [],
	blocked: null,
	dropped: {},
});

/** The form a suggestion and the answers so far give, for a reader who may write the tables `writable` marks. */
export function describeForm(
	suggestion: Suggestion,
	answers: Answers,
	writable: Writable = null,
): DescribeForm {
	const { held, dropped } = stillOffered(suggestion, answers, writable);
	const all = fields(suggestion, held, writable);
	const rows = all.find((f) => f.path === 'search');
	const blocked =
		rows?.kind === 'one' && rows.options.length === 0 && rows.unavailable.length > 0
			? 'Every table whose rows could be the items is one you may not write, so you cannot describe this dataset.'
			: null;
	const title = untitled(all);
	return {
		fields: all,
		missing: [
			...all.filter(lacking).map(({ path, title }) => ({ path, title })),
			...(title === null ? [] : [title]),
			...unplaced(all),
			...all.flatMap((f) =>
				f.kind === 'graph' && f.value !== null
					? unfinished(f.value).map((what) => ({ path: f.path, title: what }))
					: [],
			),
		],
		blocked,
		dropped,
	};
}

/** The kind of media `document`'s items are, as answered, else as filled in; null while nobody has chosen one. */
function chosenKind(document: DocumentOption, answers: Answers): string | null {
	const answered = answers['document.kind'];
	return typeof answered === 'string' ? answered : document.kind.value;
}

/** The choices whose answer swaps in another candidate's dependent roles. */
const SWAPS = ['document', 'search', 'scores'];

/** The answers without `path`'s, nor, where it picks a candidate, those of the candidate's own roles. */
const without = (answers: Answers, path: string): Answers =>
	Object.fromEntries(
		Object.entries(answers).filter(
			([key]) => key !== path && !(SWAPS.includes(path) && key.startsWith(`${path}.`)),
		),
	);

/** The answers with `path` answered `value`; choosing another candidate drops what its dependent roles were answered, and
 *  leaving out an atlas's x or its y leaves out the atlas. */
export function answer(answers: Answers, path: string, value: AnswerValue): Answers {
	const another = JSON.stringify(answers[path]) !== JSON.stringify(value);
	const next: Answers = { ...(another ? without(answers, path) : answers), [path]: value };
	if (value === null && PLACES.some((place) => place === path))
		for (const role of [...PLACES, CLUSTER, TOPICS]) next[role] = null;
	return next;
}

/** What an option picked in `field` answers on the wire: null to leave out, a span's `[start, end]`, else itself. */
export function optionAnswer(field: Field, option: string): AnswerValue {
	if (option === LEAVE_OUT) return null;
	if (field.path === 'search.time' || field.path === 'document.time_base')
		return JSON.parse(option) as string[];
	return option;
}

/** What the columns ticked in `field` answer: details keep the labels they are shown with, else their names in words. */
export function columnsAnswer(field: Field, columns: string[]): AnswerValue {
	if (field.kind !== 'many' || field.labels === null) return columns;
	const labels = field.labels;
	return columns.map((c) => ({ field: c, label: labels[c] ?? humanize(c) }));
}

/** What `field`'s details answer with `column` shown under `label`: the person's words, or the column's own name in words
 *  where they leave it blank. */
export function labelAnswer(
	field: Field & { kind: 'many' },
	column: string,
	label: string,
): AnswerValue {
	const labels = { ...field.labels, [column]: label.trim() === '' ? humanize(column) : label };
	return field.value.map((c) => ({ field: c, label: labels[c] ?? humanize(c) }));
}

/**
 * The body a save sends: only the answers to the choices the form shows now (none to a stated role, none to a role of
 * an option nobody chose), each model in the person's words trimmed, a model left blank not answered, and a null for
 * each role and atlas that would name a table the reader may not write.
 */
export function requestBody(
	suggestion: Suggestion,
	answers: Answers,
	writable: Writable = null,
): { answers: Answers } {
	const { held } = stillOffered(suggestion, answers, writable);
	const all = fields(suggestion, held, writable);
	const open = new Set(all.filter((f) => f.kind !== 'fact').map((f) => f.path));
	const body: Answers = {};
	// What names a table the reader may not write is left out on the wire, as the form shows it.
	for (const f of all)
		if ((f.kind === 'one' && f.forcedOut && !f.required) || (f.kind === 'graph' && f.forcedOut))
			body[f.path] = null;
	for (const a of suggestion.atlas)
		if (!mayWrite(writable, a.table)) body[`atlas.${a.name}`] = null;
	for (const [path, value] of Object.entries(held)) {
		if (!open.has(path)) continue;
		if (path.endsWith('.model') && typeof value === 'string') {
			if (value.trim() !== '') body[path] = value.trim();
			continue;
		}
		body[path] = value;
	}
	return { answers: body };
}

/** A role a column or a table could play, as picking it there answers it. */
export interface Offer {
	field: Field & { kind: 'one' | 'many' };
	option: string;
	/** What the option is called where it says more than the column does (a span's two columns). */
	label: string | null;
	on: boolean;
}

/** The roles `column` of `table` could play (the table itself with `column` null), each with whether it does, in the
 *  form's order. */
export function offersAt(form: DescribeForm, table: string, column: string | null): Offer[] {
	return form.fields.flatMap((field) => {
		if (field.kind !== 'one' && field.kind !== 'many') return [];
		return field.options
			.filter((o) => o.places.some((p) => p.table === table && p.column === column))
			.map((o) => ({
				field,
				option: o.value,
				label: o.places.length > 1 ? o.label : null,
				on: field.kind === 'one' ? field.value === o.value : field.value.includes(o.value),
			}));
	});
}

/** The answers with `field`'s suggestion confirmed: what it filled in, now the person's own answer. */
export function confirmed(answers: Answers, field: Field): Answers {
	if (field.kind === 'many') return answer(answers, field.path, columnsAnswer(field, field.value));
	if (field.kind === 'graph') return answer(answers, field.path, field.value);
	if (field.kind !== 'one' || field.value === null) return answers;
	return answer(answers, field.path, optionAnswer(field, field.value));
}

/** The answers with `offer` taken, or given up where it is held: a role that takes one leaves the other it had, a
 *  required one is only given up for another, and a list of columns adds or drops it. */
export function take(answers: Answers, offer: Offer): Answers {
	const { field, option, on } = offer;
	if (field.kind === 'many') {
		const columns = on ? field.value.filter((c) => c !== option) : [...field.value, option];
		return answer(answers, field.path, columnsAnswer(field, columns));
	}
	if (on && field.required) return answers;
	return answer(answers, field.path, optionAnswer(field, on ? LEAVE_OUT : option));
}
