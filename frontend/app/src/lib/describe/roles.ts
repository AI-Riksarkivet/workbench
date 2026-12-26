/** The description's roles as its pane lists them: in the groups a person thinks of them by, and named in a sentence. */
import { reasonsOf } from '#lib/dock/status.ts';
import type { Field } from './form.ts';

const GROUPS: readonly (readonly [string, RegExp])[] = [
	['Documents', /^document(\.|$)/],
	['Items', /^search(\.|$)/],
	['Also in the tables', /^(frames|diarization|topics|graph|atlas)(\.|$)/],
	['Vectors and scores', /^(vectors|embeddings|scores)(\.|$)/],
];

export interface RoleGroup {
	name: string;
	fields: Field[];
	/** Why each part of the group no field stands for was left out: another atlas, another search. */
	lost: string[];
}

/** `fields` in their groups, those nothing in the tables fits apart: they are named once, in one line. A role in `lost`,
 *  the roles left out of the description that applies, keeps its place, where why is said; a part with no field of its own
 *  is said in its group. */
export function grouped(
	fields: readonly Field[],
	{
		editing = false,
		lost = {},
	}: { editing?: boolean; lost?: Readonly<Record<string, string>> } = {},
): { groups: RoleGroup[]; absent: Field[] } {
	// A graph is stated in a person's own words, so it can be stated, and stand, where nothing in the tables suggests one.
	const own = (field: Field): boolean =>
		field.kind === 'graph' && (editing || field.value !== null);
	const held = fields.filter(
		(field) => field.state !== 'absent' || own(field) || Object.hasOwn(lost, field.path),
	);
	const parts = Object.entries(lost).filter(([path]) => !fields.some((f) => f.path === path));
	return {
		groups: GROUPS.map(([name, paths]) => ({
			name,
			fields: held.filter((field) => paths.test(field.path)),
			lost: reasonsOf(Object.fromEntries(parts.filter(([path]) => paths.test(path)))),
		})).filter((group) => group.fields.length > 0 || group.lost.length > 0),
		absent: fields.filter((field) => !held.includes(field)),
	};
}

/** What a role is for, said when it is opened to be answered: its name says which it is, and this what it does. */
const PURPOSE: Readonly<Record<string, string>> = {
	document: 'The table with a row a document, and its column of pictures, recordings or films.',
	'document.time_base':
		'How long one frame or sample lasts, which times on a recording are counted in.',
	'document.title': 'What a document is called.',
	'document.metadata': 'What is shown beside a document, each under a label of yours.',
	search: 'The table whose rows are searched, opened, sent to a project and labelled.',
	'search.filterable': 'The columns a search can be narrowed by.',
	'search.key_fields': 'The columns that together name one row and no other.',
	'search.doc_key': 'The column holding the key of the document a row belongs to.',
	'search.time': 'Where in its recording a row starts and ends, in seconds.',
	'search.body': 'The text a row is read by.',
	'search.title': 'What a row is called in a list.',
	'search.caption': 'A line shown under a row’s title.',
	'search.metadata': 'What is shown beside a row, each under a label of yours.',
	'search.alignments': 'When each word was said.',
	'search.atlas_x': 'How far right a row’s point stands in the Atlas panel.',
	'search.atlas_y': 'How far down a row’s point stands in the Atlas panel.',
	'search.atlas_cluster':
		'The cluster a row’s point belongs to, which the Atlas panel colours it by.',
	'search.atlas_topics':
		'What a row is about, the broadest first: the Atlas panel names and colours its parts by it.',
	frames: 'A picture for each row.',
	'frames.thumbnail': 'A small copy of a row’s picture, which lists and the map load in its place.',
	diarization: 'Who speaks when.',
	topics: 'The tree of topics the Tree panel draws.',
	graph:
		'The tables whose rows are the nodes the Graph panel draws, and those that say how they relate.',
	embeddings: 'The vectors a project compares items by, to pick the least alike.',
	scores: 'How sure a model was of each row, so a project can ask about the least sure first.',
};

export const purposeOf = (path: string): string | null => PURPOSE[path] ?? null;

/** What the form has no role of its own for (`workbench.lancekit.declaring.differing`). */
const OTHER_NAMES: Readonly<Record<string, string>> = {
	'search.other': 'the other searches',
	atlas: 'the atlas',
	'embeddings.model': 'the model behind the compared vectors',
	other: 'what this form does not show',
};

/** The roles at `paths` as a phrase: "Body text, A row's title and the atlas". */
export function roleNames(paths: readonly string[], fields: readonly Field[]): string {
	const named = paths.map(
		(path) => fields.find((field) => field.path === path)?.title ?? OTHER_NAMES[path] ?? path,
	);
	return new Intl.ListFormat('en', { type: 'conjunction' }).format(named);
}
