/**
 * A dataset's descriptor as a person sets it: the viewer's `GET /api/datasets/{id}/descriptor/suggestion` (what the
 * dataset's tables tell, role by role: stated where Lance or the dataset's own descriptor states it, suggested where
 * exactly one candidate fits, asked where two fit or only a person knows, absent where nothing fits;
 * `workbench.lancekit.suggestion`), and the annotator's `/descriptors/{dataset}` (`annotator.api.v1.endpoints.descriptors`):
 * `GET` for the record a person set and whether the reader may set one (its write check, run as a save would run it, and
 * its refusal in the words a save would answer), `PUT` with the person's answers and `DELETE` to clear it. The annotator
 * makes the suggestion again from the tables and builds the descriptor itself (`workbench.lancekit.declaring`): the
 * browser sends answers, never a descriptor.
 */
import { GraphDeclSchema } from '@workbench/explorer-api/descriptor';
import * as v from 'valibot';
import { query } from '#lib/reads.svelte.ts';
import { readJSON, writeJSON, type ApiResult } from './client.ts';
import { descriptorRevisionQuery, noteDescriptorRevision } from './descriptor-revision.ts';
import { serviceUrl } from './services.ts';
import { orFail } from './datasets.api.ts';

export const CHOICE_STATES = ['stated', 'suggested', 'asked', 'absent'] as const;
export type ChoiceState = (typeof CHOICE_STATES)[number];

/** The rules that gave a role its candidates (`workbench.lancekit.suggestion.Reason`). */
export const REASONS = [
	'descriptor',
	'full-text-index',
	'filter-index',
	'filter-columns',
	'primary-key',
	'blob-column',
	'mime-column-name',
	'mime-column-beside',
	'mime-sample',
	'no-mime-sample',
	'thumbnail-name',
	'frame-index-column',
	'full-text-tables',
	'vector-tables',
	'every-table',
	'id-column-name',
	'key-columns',
	'shared-id-column',
	'start-end-names',
	'full-text-column',
	'written-columns',
	'text-columns',
	'detail-columns',
	'alignment-sample',
	'turn-columns',
	'topic-tree-columns',
	'graph-tables',
	'keys-named',
	'embedding-functions-hint',
	'vector-columns',
	'score-column-name',
	'only-a-person-knows',
	'several-key-columns',
	'not-media-types',
	'not-an-image',
	'integer-span',
	'unrelated-key',
	'time-base-names',
	'int32-pairs',
	'point-names',
	'cluster-name',
	'number-columns',
	'whole-number-columns',
	'own-score-column',
	'own-distance-column',
] as const;
export type Reason = (typeof REASONS)[number];

const Origin = v.picklist(['lance', 'descriptor']);

/** One role: where its answer comes from, the value filled in, the candidates a person picks from, and why. */
function choice<T extends v.GenericSchema>(of: T) {
	return v.object({
		state: v.picklist(CHOICE_STATES),
		value: v.nullable(of),
		candidates: v.array(of),
		stated_by: v.nullable(Origin),
		reason: v.nullable(v.picklist(REASONS)),
	});
}

/** A role whose value is a list (of columns, or of metadata fields), picked from the columns listed as candidates. */
function listChoice<T extends v.GenericSchema>(of: T) {
	return v.object({
		state: v.picklist(CHOICE_STATES),
		value: v.nullable(v.array(of)),
		candidates: v.array(v.string()),
		stated_by: v.nullable(Origin),
		reason: v.nullable(v.picklist(REASONS)),
	});
}

const MediaKind = v.picklist(['image', 'audio', 'video']);
const Fts = v.object({ table: v.string(), column: v.string() });
const Span = v.object({ start: v.string(), end: v.string() });
/** The two int32 columns of a document's row that hold its time base: one frame or sample lasts `num`/`den` seconds. */
const TimeBaseColumns = v.object({ num: v.string(), den: v.string() });
const MetadataField = v.object({ field: v.string(), label: v.string() });
export type MetadataField = v.InferOutput<typeof MetadataField>;

const DocumentOption = v.object({
	table: v.string(),
	media_blob: v.string(),
	mime: choice(v.string()),
	kind: choice(MediaKind),
	thumbnail: choice(v.string()),
	thumbnail_mime: choice(v.string()),
	/** The columns that hold each document's time base, what a label's time on a recording or a film counts in. */
	time_base: choice(TimeBaseColumns),
	/** What names a document, and the details shown beside it, in the documents' list. */
	title: listChoice(v.string()),
	metadata: listChoice(MetadataField),
});
export type DocumentOption = v.InferOutput<typeof DocumentOption>;

/** A column the items' frames are read from, and the thumbnail beside it. */
const FrameOption = v.object({
	table: v.string(),
	picture: v.string(),
	thumbnail: choice(v.string()),
	thumbnail_mime: choice(v.string()),
});
export type FrameOption = v.InferOutput<typeof FrameOption>;

const SearchOption = v.object({
	row_table: v.string(),
	fts: choice(Fts),
	filterable: listChoice(v.string()),
	key_fields: listChoice(v.string()),
	doc_key: choice(v.string()),
	time: choice(Span),
	body: choice(v.string()),
	title: listChoice(v.string()),
	caption: choice(v.string()),
	metadata: listChoice(MetadataField),
	/** The row table's column of word alignments, as the `alignments` capability names it. */
	alignments: choice(v.string()),
	/** The atlas of the table's own rows: the columns that place each, and the one its points are grouped by. */
	atlas_x: choice(v.string()),
	atlas_y: choice(v.string()),
	atlas_cluster: choice(v.string()),
	/** What a row's point is about, the broadest column first, on every atlas of the table's own rows. */
	atlas_topics: listChoice(v.string()),
});
export type SearchOption = v.InferOutput<typeof SearchOption>;

const ScoreOption = v.object({ table: v.string(), column: v.string(), model: choice(v.string()) });
export type ScoreOption = v.InferOutput<typeof ScoreOption>;

const VectorFacts = v.object({
	table: v.string(),
	column: v.string(),
	dim: v.number(),
	metric: v.nullable(v.string()),
	source: choice(v.string()),
	model: choice(v.string()),
});
export type VectorFacts = v.InferOutput<typeof VectorFacts>;

/** An atlas kept or left out whole: one told by its columns' names, or one drawn from another table than the items'. */
const AtlasOption = v.object({
	name: v.string(),
	table: v.string(),
	x: v.string(),
	y: v.string(),
	cluster: v.nullable(v.string()),
});

/** A person's answer to one choice: a column or a candidate's key, a list of columns, the metadata fields with their
 *  labels, the graph as its node types and relationships, or null to leave an optional role out. */
const AnswerValue = v.union([
	v.string(),
	v.array(v.string()),
	v.array(MetadataField),
	GraphDeclSchema,
	v.null(),
]);
export type AnswerValue = v.InferOutput<typeof AnswerValue>;
const Answers = v.record(v.string(), AnswerValue);
export type Answers = v.InferOutput<typeof Answers>;

/** Who declared a dataset's descriptor (`workbench.lancekit.descriptor.DeclaredBy`). */
const DeclaredBy = v.picklist(['file', 'stamp', 'person']);

export const SuggestionSchema = v.object({
	dataset: v.string(),
	declared_by: v.nullable(DeclaredBy),
	document: choice(DocumentOption),
	search: choice(SearchOption),
	atlas: v.array(AtlasOption),
	frames: choice(FrameOption),
	diarization: choice(v.string()),
	topics: choice(v.string()),
	graph: choice(GraphDeclSchema),
	vectors: v.array(VectorFacts),
	embeddings: choice(v.string()),
	scores: choice(ScoreOption),
	answers: v.nullable(Answers),
});
export type Suggestion = v.InferOutput<typeof SuggestionSchema>;

/** The record a person set, as a reader it applies to may see it (`RecordView`). */
const RecordView = v.object({
	set_by: v.string(),
	set_at: v.string(),
	revision: v.number(),
	answers: Answers,
	/** A table it names no longer exists: told only to who may clear it. */
	dead: v.boolean(),
});

/** What the form shows before a person fills it in (`DescriptorStanding`): the record that applies to the reader,
 *  whether a save by them might be accepted (else why not), and which of the tables they opened they may write. */
const Standing = v.object({
	record: v.nullable(RecordView),
	may_set: v.boolean(),
	refusal: v.nullable(v.string()),
	/** Whether the reader may clear the record: its setter always, else who may write every table it names that exists. */
	may_clear: v.boolean(),
	writable: v.record(v.string(), v.boolean()),
});
export type Standing = v.InferOutput<typeof Standing>;

export type RecordView = v.InferOutput<typeof RecordView>;

/** A clear's own revision (`Cleared`), which the dataset's reads name after it. */
const Cleared = v.object({ revision: v.number() });

const at = (dataset: string): string =>
	serviceUrl('annotator', `/descriptors/${encodeURIComponent(dataset)}`);

/** The descriptor the dataset's tables tell, read as the reader. */
export const descriptorSuggestion = query(v.string(), async (id) =>
	orFail(
		await readJSON(
			serviceUrl(
				'viewer',
				`/api/datasets/${encodeURIComponent(id)}/descriptor/suggestion${descriptorRevisionQuery(id)}`,
			),
			SuggestionSchema,
			'the viewer',
		),
	),
);

/** The record a person set on the dataset and whether the reader may set one: a 403 or 404 as a read of it answers. */
export const descriptorStanding = query(v.string(), async (id) =>
	orFail(await readJSON(at(id), Standing, 'the annotator')),
);

/** Set the dataset's descriptor from the person's answers. A refused answer is a 422 whose `choice` names it. */
export async function setDescriptor({
	dataset,
	answers,
}: {
	dataset: string;
	answers: Answers;
}): Promise<ApiResult<RecordView>> {
	const result = await writeJSON(at(dataset), { answers }, RecordView, 'the annotator', {
		method: 'PUT',
	});
	if (result.ok) noteDescriptorRevision(dataset, result.data.revision);
	return result;
}

/** Clear the descriptor a person set, after which the dataset is a plain table again. A save and a clear note the revision
 *  they answered, which every later read of the dataset names (`descriptor-revision.ts`). */
export async function clearDescriptor({
	dataset,
}: {
	dataset: string;
}): Promise<ApiResult<{ revision: number }>> {
	const result = await writeJSON(at(dataset), {}, Cleared, 'the annotator', { method: 'DELETE' });
	if (result.ok) noteDescriptorRevision(dataset, result.data.revision);
	return result;
}
