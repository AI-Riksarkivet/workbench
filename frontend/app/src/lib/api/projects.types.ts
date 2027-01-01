/**
 * Wire types for the annotator's project plane, validated with valibot as each answer reaches the browser.
 *
 * VOCABULARY: the wire says `project` for what every reader-facing surface calls a LABELING TASK
 * (the campaign: ontology + review policy + sent items), and `task` for one item's assignment
 * (the claim/submit/review FSM unit, which readers meet as an "item"). The reader vocabulary is
 * unified — routes say `/tasks/<id>`, copy says "labeling task"/"item" — while the wire keeps
 * these names: renaming the service's aggregate touches its state tables, the FGA model and the
 * publish lineage, and is a separate decision from what a person reads.
 *
 * The backend supplies `legal_events` derived from its own transition tables (machines.py) — the
 * UI renders THAT list and never hardcodes a second copy of the state machine. Each legal event
 * carries the permission that gates it so the UI can explain an action; the actual gate stays
 * server-side, where a denial is a 403, not a disabled button.
 */
import * as v from 'valibot';
import { choosable, standing } from '#lib/labels/class-tree.ts';

export const ProjectStateSchema = v.picklist([
	'draft',
	'labeling',
	'frozen',
	'publishing',
	'published',
	'publish_failed',
	'archived',
]);
export type ProjectState = v.InferOutput<typeof ProjectStateSchema>;

export const TaskStateSchema = v.picklist([
	'unassigned',
	'claimed',
	'in_review',
	'changes_requested',
	'accepted',
	'skipped',
]);
export type TaskState = v.InferOutput<typeof TaskStateSchema>;

/** One principal-fireable transition, straight from the machine tables. */
export const LegalEventSchema = v.object({
	event: v.string(),
	to: v.string(),
	permission: v.string(),
});
export type LegalEvent = v.InferOutput<typeof LegalEventSchema>;

/** What the lakehouse's lineage holds of a publish, as the annotator read it back from the provenance door. */
const PublishLineageSchema = v.object({
	read_at: v.string(),
	run_id: v.string(),
	versions: v.optional(v.array(v.number()), []),
	/** The run's inputs the lakehouse recorded, by qualified name. */
	inputs: v.optional(v.array(v.string()), []),
	/** Whether every version the publish wrote is recorded as its run's commit, with the inputs it named. */
	holds: v.boolean(),
	problem: v.nullish(v.string()),
});

const PublishRecordSchema = v.object({
	table_id: v.string(),
	namespace: v.string(),
	/** The version at which the table holds every published row. */
	version: v.number(),
	publish_id: v.string(),
	published_at: v.string(),
	published_by: v.string(),
	rows: v.optional(v.number(), 0),
	versions: v.optional(v.array(v.number()), []),
	inputs: v.optional(v.array(v.string()), []),
	lineage: v.nullish(PublishLineageSchema),
});

/** Where a project's accepted labels may be exported besides the lakehouse (ADR 0039): a Lance table, or a folder in
 *  the Hugging Face dataset layout, at an S3 location the workbench was granted. */
export const ExportKindSchema = v.picklist(['lance', 'huggingface']);
export type ExportKind = v.InferOutput<typeof ExportKindSchema>;

const ExportTargetSchema = v.object({
	target_id: v.string(),
	kind: ExportKindSchema,
	location: v.string(),
	added_by: v.nullish(v.string()),
	added_at: v.nullish(v.string()),
});

/** One export to a target: where it writes, and how far it got. */
export const ProjectExportSchema = v.object({
	export_id: v.string(),
	kind: ExportKindSchema,
	location: v.string(),
	uri: v.string(),
	exported_at: v.string(),
	started_by: v.string(),
	/** Who last had it go on after it failed. */
	resumed_by: v.nullable(v.string()),
	state: v.picklist(['writing', 'written', 'failed']),
	/** How many items the project held when it started, and how many of them it has read. */
	items: v.nullable(v.number()),
	items_read: v.number(),
	/** How many batches it is written in, 0 until every item was read, and how many are. */
	batches: v.number(),
	batches_written: v.number(),
	rows: v.nullable(v.number()),
	error: v.nullable(v.string()),
	/** Whether a failed export may go on from where it stopped; where not, a new one takes its place. */
	resumable: v.boolean(),
});
export type ProjectExport = v.InferOutput<typeof ProjectExportSchema>;

/** What a publish in progress has written, batch by batch: what stands when it fails part way. */
const PublishWritesSchema = v.object({
	table_id: v.string(),
	batches: v.number(),
	rows: v.number(),
	planned: v.optional(
		v.array(
			v.object({
				index: v.number(),
				start: v.number(),
				end: v.number(),
				digest: v.nullish(v.string()),
				version: v.nullish(v.number()),
			}),
		),
		[],
	),
});

/** A publish given up after it failed: the partial table it left in the lakehouse, which no publish marked whole. */
const AbandonedPublishSchema = v.object({
	publish_id: v.string(),
	table_id: v.string(),
	version: v.nullish(v.number()),
	batches_written: v.number(),
	batches: v.number(),
	abandoned_at: v.string(),
	abandoned_by: v.string(),
});

/** One typed field an annotation of its owning class must (or may) answer. */
const OutputAttrSchema = v.object({
	name: v.string(),
	type: v.optional(v.string(), 'free'),
	choices: v.optional(v.array(v.string()), []),
	required: v.optional(v.boolean(), false),
});

/** One class in the taxonomy — and the ONLY place its tools and attributes are declared. */
const LabelClassSchema = v.object({
	name: v.string(),
	/** The class it stands under. What a class says nothing of it takes from there (`#lib/labels/class-tree.ts`). */
	parent: v.nullish(v.string()),
	/** Whether it only holds the ones under it, and is no label itself. */
	group: v.optional(v.boolean()),
	colour: v.nullish(v.string()),
	/** What the class means and when to use it, read beside it wherever it is picked; empty says none. */
	meaning: v.optional(v.string(), ''),
	/** One item of a dataset that shows it. */
	example: v.nullish(
		v.object({ dataset: v.string(), key: v.string(), table: v.nullish(v.string()) }),
	),
	/** Which primitives this class may be drawn with. Empty = its parent's, or any. */
	tools: v.optional(v.array(v.string()), []),
	/** This class's regions carry TRANSCRIBED TEXT (the row's `text` facet) — the inspector
	 *  offers transcription editing per this declaration once any class declares. */
	transcribe: v.nullish(v.boolean()),
	attributes: v.optional(v.array(OutputAttrSchema), []),
	/** At-least-once, declared per class: a project-wide list would make every class mandatory the moment
	 *  it named them all. */
	required: v.optional(v.boolean(), false),
});

/** A typed LINK between two annotations — the structure KIE and DocVQA need. */
const RelationClassSchema = v.object({
	name: v.string(),
	from_classes: v.optional(v.array(v.string()), []),
	to_classes: v.optional(v.array(v.string()), []),
	directed: v.optional(v.boolean(), true),
	required: v.optional(v.boolean(), false),
});

/**
 * The whole labeling task definition, as ONE object — mirrors the service's `LabelOntology`.
 *
 * Replaces the `TaskTemplateSchema` + `label_schema` PAIR. Nothing cross-checked those two, and
 * they disagreed in ways the estate acted on: the create dialog derived a `required_labels` list
 * from every class name AND a separate taxonomy from the same textarea, the published facet stamped
 * its class list from one while enforcement read the other, and the class list was never captured
 * onto a task at all — so the one property a taxonomy is FOR, that a label belongs to it, went
 * unenforced and `label="asdf"` published.
 *
 * There is no `enforce` flag. It was a document-wide kill switch that voided explicitly authored
 * declarations; here an ontology with no classes constrains nothing, and everything declared
 * applies. `kind` is a free string (aligned with Hugging Face pipeline ids by convention), because
 * a task-type name buys a shared vocabulary, not a contract.
 */
const LabelOntologySchema = v.object({
	kind: v.optional(v.string(), ''),
	classes: v.optional(v.array(LabelClassSchema), []),
	relations: v.optional(v.array(RelationClassSchema), []),
	allow_empty: v.optional(v.boolean(), false),
});
/** The ontology as a write sends it: the whole document. */
export type Ontology = v.InferInput<typeof LabelOntologySchema>;
type LabelOntology = v.InferOutput<typeof LabelOntologySchema>;

/**
 * The shape types a task's ontology permits: the union of every class's tools, derived so it cannot disagree with the
 * taxonomy. Empty means unconstrained: an ontology that declares nothing, or one with a class that may be drawn with
 * anything (restricting the rail would hide a tool that class permits). Mirrors `LabelOntology.tools` in the service.
 */
export function ontologyTools(ontology: LabelOntology | undefined): string[] {
	if (!ontology || (ontology.classes.length === 0 && ontology.relations.length === 0)) return [];
	const classes = choosable(standing(ontology.classes));
	if (classes.some((c) => c.tools.length === 0)) return [];
	return [...new Set(classes.flatMap((c) => c.tools))];
}

/** Consensus v1's merge step: the manager's canonical PICK for one replica group. */
export const AdjudicationSchema = v.object({
	task_id: v.string(),
	by: v.string(),
	at: v.string(),
});
export type Adjudication = v.InferOutput<typeof AdjudicationSchema>;

/** A project's sampling strategy (ADR 0034). */
export const SamplingStrategySchema = v.picklist(['off', 'least_sure', 'least_alike', 'mix']);
export type SamplingStrategy = v.InferOutput<typeof SamplingStrategySchema>;

/** A project's automatic acceptance (ADR 0031): on or off, the score every proposal of an item must meet, the share
 *  of the items it accepts a person still checks, and who last changed it and when. */
const AutoAcceptSchema = v.object({
	enabled: v.boolean(),
	threshold: v.number(),
	sample_rate: v.number(),
	set_by: v.nullable(v.string()),
	set_at: v.nullable(v.string()),
});

export const ProjectSchema = v.object({
	project_id: v.string(),
	tenant: v.string(),
	slug: v.string(),
	title: v.optional(v.string(), ''),
	description: v.optional(v.string(), ''),
	// Annotator-facing labeling instructions (how to label), distinct from description (what/why).
	instructions: v.optional(v.string(), ''),
	state: ProjectStateSchema,
	review_required: v.optional(v.boolean(), true),
	lease_seconds: v.optional(v.number(), 1800),
	// Consensus v1: how many independent annotators label each sent item (1 = ordinary).
	consensus_n: v.optional(v.number(), 1),
	// Replica group id → the manager's canonical pick (empty until someone adjudicates).
	adjudications: v.optional(v.record(v.string(), AdjudicationSchema), {}),
	// The whole task definition; an empty one is the unconstrained default.
	ontology: v.optional(LabelOntologySchema, {
		kind: '',
		classes: [],
		relations: [],
		allow_empty: false,
	}),
	counts: v.optional(v.record(v.string(), v.number()), {}),
	created_at: v.nullish(v.string()),
	created_by: v.nullish(v.string()),
	updated_at: v.nullish(v.string()),
	published: v.nullish(PublishRecordSchema),
	publish_error: v.nullish(v.string()),
	publish_progress: v.nullish(v.string()),
	/** When the publish last recorded a step: how long it has shown no progress. */
	publish_progress_at: v.nullish(v.string()),
	pending_target_namespace: v.nullish(v.string()),
	pending_writes: v.nullish(PublishWritesSchema),
	abandoned_publishes: v.optional(v.array(AbandonedPublishSchema), []),
	export_targets: v.optional(v.array(ExportTargetSchema), []),
	/** The model that judges the project's submissions, as the deployment's model endpoint names it; empty: none. */
	judge_model: v.optional(v.string(), ''),
	/** How the project's queue is ordered (ADR 0034): by its sampling model's doubt (`least_sure`), by how unlike the
	 *  labelled items an item is (`least_alike`), the two interleaved (`mix`), or in item order (`off`). */
	sampling: v.optional(SamplingStrategySchema, 'off'),
	/** The model whose doubt `least_sure` and `mix` order by, as the deployment's endpoint names it; empty: none. */
	sampling_model: v.optional(v.string(), ''),
	/** Whether a model's confident proposals are accepted with no person, at which score and checked share (ADR 0031),
	 *  and who last changed it and when. Off by default. */
	auto_accept: v.optional(AutoAcceptSchema, {
		enabled: false,
		threshold: 0.95,
		sample_rate: 0.01,
		set_by: null,
		set_at: null,
	}),
});
export type Project = v.InferOutput<typeof ProjectSchema>;

/** The project whose classes were replaced, and how many suggestions of items nobody has started lost a class that is no
 *  longer the project's. */
export const OntologyReplacedSchema = v.object({
	...ProjectSchema.entries,
	suggestions_unlabelled: v.optional(v.number(), 0),
});
export type OntologyReplaced = v.InferOutput<typeof OntologyReplacedSchema>;

/** What became of one model version's proposals on a project (`GET /projects/{id}/models`), and how often a person's
 *  check of its automatic acceptances overturned it. */
const VersionOutcomeSchema = v.object({
	model: v.string(),
	version: v.string(),
	proposed: v.number(),
	waiting: v.number(),
	kept: v.number(),
	changed: v.number(),
	removed: v.number(),
	accepted_automatically: v.number(),
	checks_waiting: v.number(),
	checked: v.number(),
	overturned: v.number(),
	overturn_rate: v.nullable(v.number()),
});
export const ModelOutcomesSchema = v.object({ versions: v.array(VersionOutcomeSchema) });
export type ModelOutcomes = v.InferOutput<typeof ModelOutcomesSchema>;

export const ProjectListSchema = v.object({
	projects: v.array(ProjectSchema),
	total: v.number(),
	/** Whether the store's list of the projects the reader holds `can` on was cut at its maximum. */
	truncated: v.boolean(),
});
export type ProjectList = v.InferOutput<typeof ProjectListSchema>;

/** Each principal an answer names → the name they last wrote under in the annotator, where one is kept: shown in
 *  place of the principal, the principal its tooltip (`PersonName.svelte`). */
export const PeopleSchema = v.optional(v.record(v.string(), v.string()), {});

/** Whether this deployment can export a project's labels (ADR 0039), and the locations it was granted: the publish
 *  screen offers a target only under one of them, and offers none with no store. */
export const ExportReachSchema = v.object({
	store: v.boolean(),
	grants: v.array(v.string()),
});
export type ExportReach = v.InferOutput<typeof ExportReachSchema>;

export const ProjectDetailSchema = v.object({
	project: ProjectSchema,
	legal_events: v.array(LegalEventSchema),
	/** The project permissions the READER holds (`can_manage`, `can_review`, …): an action is offered only to someone
	 *  its door would let through, and the door still decides. */
	permissions: v.array(v.string()),
	/** The kept names of everyone the project names: who set its automatic acceptance, published it, picked a replica. */
	people: PeopleSchema,
	exports: ExportReachSchema,
	/** The project's last five exports, oldest first, each as far as it has come. */
	recent_exports: v.array(ProjectExportSchema),
	/** Why this deployment has nowhere to publish to, in the annotator's words; null where it has. */
	nowhere_to_publish: v.nullish(v.string(), null),
});
export type ProjectDetail = v.InferOutput<typeof ProjectDetailSchema>;

export type People = Record<string, string>;

const ReviewNoteSchema = v.object({
	by: v.string(),
	at: v.string(),
	action: v.string(),
	message: v.optional(v.string(), ''),
	shape_ids: v.optional(v.array(v.string()), []),
});

/** One thing a judge disagreed with: a shape of the submission, or the item as a whole (`shape_id` null), with the class
 *  it would have given instead where it names one. */
const FlagSchema = v.object({
	shape_id: v.nullable(v.string()),
	reason: v.string(),
	suggested_label: v.optional(v.string(), ''),
	score: v.number(),
});
/** What a project's judge said of one submission (ADR 0026), and what its reviewer then decided. It decides nothing:
 *  a reviewer accepts or sends back every item, and the verdict only orders and marks their list. */
export const JudgementSchema = v.object({
	task_id: v.string(),
	submitted_at: v.string(),
	revision: v.number(),
	model: v.string(),
	version: v.string(),
	judged_at: v.string(),
	asked_by: v.string(),
	flags: v.array(FlagSchema),
	settled_by: v.nullish(v.string()),
	settled_at: v.nullish(v.string()),
	settled_action: v.nullish(v.picklist(['accepted', 'fix_and_accept', 'request_changes'])),
	/** Whether the reviewer agreed with the flags, once decided; null on a submission with none. */
	agreed: v.nullish(v.boolean()),
});
export type Judgement = v.InferOutput<typeof JudgementSchema>;

/** A project's judge as a listing reads it (`include=judge`): the model it names, whether it can be asked and why not,
 *  and how it has read the items the filter matches. */
const JudgeStateSchema = v.object({
	model: v.string(),
	available: v.boolean(),
	reason: v.string(),
	flagged: v.number(),
	clear: v.number(),
	unread: v.number(),
});
export type JudgeState = v.InferOutput<typeof JudgeStateSchema>;

/** A model's score on one item (`annotator.sampling.Sampling`): its doubt (1 less its confidence), or that it proposed
 *  nothing the item takes (`score` null), with the model and version that scored it, who asked and when. */
export const SamplingSchema = v.object({
	task_id: v.string(),
	kind: v.picklist(['least_sure', 'proposed_nothing']),
	score: v.nullable(v.number()),
	model: v.string(),
	version: v.string(),
	asked_by: v.string(),
	scored_at: v.string(),
});
export type Sampling = v.InferOutput<typeof SamplingSchema>;

/** How unlike the labelled items one item is (`annotator.sampling.Novelty`): the cosine distance from the nearest of
 *  `against` labelled or already chosen items, by the dataset's `vectors`. */
const NoveltySchema = v.object({
	task_id: v.string(),
	novelty: v.number(),
	against: v.number(),
	vectors: v.string(),
	model: v.nullable(v.string()),
	asked_by: v.string(),
	measured_at: v.string(),
});

/** What sampling knows of one listed item (`include=sampling`), and which strategy placed it where it is in a listing
 *  sorted by sampling (null otherwise, or where nothing placed it). */
const ItemSamplingSchema = v.object({
	score: v.nullable(SamplingSchema),
	novelty: v.nullable(NoveltySchema),
	placed_by: v.nullish(v.picklist(['least_sure', 'least_alike'])),
});
export type ItemSampling = v.InferOutput<typeof ItemSamplingSchema>;

/** Why an item was sent: sampling chose it (with the strategy, number and model it was chosen by), or a person did. */
const ChosenSchema = v.object({
	by: v.picklist(['sampling', 'person']),
	kind: v.nullable(v.picklist(['least_sure', 'least_alike'])),
	score: v.nullable(v.number()),
	model: v.nullable(v.string()),
});
export type Chosen = v.InferOutput<typeof ChosenSchema>;

/** A project's sampling as a listing reads it (`include=sampling`): its strategy and model, whether it can order the
 *  list and why not, whether a model can be asked, and how many of the filter's items have each number. */
const SamplingStateSchema = v.object({
	strategy: SamplingStrategySchema,
	model: v.string(),
	available: v.boolean(),
	reason: v.string(),
	asks: v.boolean(),
	scored: v.number(),
	unscored: v.number(),
	measured: v.number(),
	unmeasured: v.number(),
});
export type SamplingState = v.InferOutput<typeof SamplingStateSchema>;

/** The full task document (the details fan-out), plus its own legal events. */
export const TaskDetailSchema = v.object({
	task_id: v.string(),
	project_id: v.string(),
	state: TaskStateSchema,
	assignee: v.nullish(v.string()),
	lease_expires_at: v.nullish(v.string()),
	source: v.object({
		kind: v.string(),
		keys: v.optional(v.array(v.string()), []),
		where: v.nullish(v.string()),
		/** The source dataset's version AT SEND TIME — the reproducibility pin (#83).
		 *
		 *  The server has always sent this: `Task.source` is a full `ItemSource`, which carries
		 *  `dataset_version`. This schema did not declare it, and `v.object` STRIPS undeclared keys,
		 *  so it was discarded at the boundary and no surface could render it. That is the whole
		 *  shape of the origin problem in miniature — the fact travels, the contract drops it, and
		 *  the omission is invisible because nothing errors. */
		dataset_version: v.nullish(v.number()),
		/** The table the item was read from, by its qualified name, which its row is read from again; null where the
		 *  dataset declares no search. */
		table: v.nullish(v.string()),
	}),
	media: v.object({
		kind: v.string(),
		image_url: v.nullish(v.string()),
		media_url: v.nullish(v.string()),
	}),
	review_required: v.optional(v.boolean(), true),
	// Consensus v1: the replica group this item belongs to; null for an ordinary item.
	replica_of: v.nullish(v.string()),
	submitted_by: v.nullish(v.string()),
	submitted_at: v.nullish(v.string()),
	reviewed_by: v.nullish(v.string()),
	reviewed_at: v.nullish(v.string()),
	review_action: v.nullish(v.string()),
	/** PRE-ANNOTATIONS attached at send — what a bulk label, an import, or a model suggested for this
	 *  item, before anyone opened it.
	 *
	 *  Declared because valibot's `v.object` strips what it does not declare, in silence: the server
	 *  returns the whole task document (`list_project_tasks` spreads `**doc`), and an undeclared
	 *  prediction would make a bulk send's label invisible in the queue it is reviewed from.
	 *
	 *  `source` is read but never WRITTEN by any client: the service stamps it (`BULK_SOURCE`), and it
	 *  is how every surface tells suggested work from drawn work. */
	prediction: v.optional(
		v.array(
			v.object({
				shape_type: v.string(),
				label: v.nullish(v.string()),
				source: v.nullish(v.string()),
				confidence: v.nullish(v.number()),
			}),
		),
		[],
	),
	review_notes: v.optional(v.array(ReviewNoteSchema), []),
	/** How the project's automatic acceptance took the item's proposals with no person (ADR 0031), and whether the item
	 *  was drawn for a person's check, and what the check found; null for an item a person decided. */
	auto_acceptance: v.nullish(
		v.object({
			at: v.string(),
			asked_by: v.string(),
			threshold: v.number(),
			sample_rate: v.number(),
			checked: v.boolean(),
			models: v.array(v.object({ model: v.string(), version: v.nullable(v.string()) })),
			check: v.nullable(v.object({ by: v.string(), at: v.string(), overturned: v.boolean() })),
			/** When a manager reopened the item into people's work: no longer the model's. */
			closed_at: v.nullish(v.string()),
		}),
	),
	/** Everyone who ever held the item, in order. */
	holders: v.optional(v.array(v.string()), []),
	/** The task's own recent trail, oldest first (`Task.transitions`; the oldest rows fall off past its bound): each
	 *  transition, when and by whom. */
	transitions: v.optional(
		v.array(
			v.object({
				at: v.string(),
				by: v.string(),
				event: v.string(),
				/** The state it left and the one it reached (the store's `from_state`, `to_state`). */
				from: v.string(),
				to: v.string(),
			}),
		),
		[],
	),
	sent_at: v.nullish(v.string()),
	legal_events: v.optional(v.array(LegalEventSchema), []),
	/** Whether this reader may read the item's work now, by the rule the annotator's doors refuse by: where it is false,
	 *  the page asks for none of it. */
	work_readable: v.boolean(),
	/** A single task's read names its people here; a listing's details share the listing's `people`. */
	people: PeopleSchema,
	// The ontology CAPTURED onto this item at send. The server has always sent the capture —
	// valibot's `v.object` strips unknown keys, so declaring it here is what lets the canvas see the
	// contract it will be judged against, instead of learning the rule from a 409 after the work.
	ontology: v.optional(LabelOntologySchema),
	/** A listing's `include=work`: the revision a change to the item's work is built on, its whole-item tags (at most
	 *  64, `tags_cut` past them) and how many proposals of any shape nobody kept or removed (an item holding one is not
	 *  submitted), or null where the reader may not read its work. Absent unless asked for. */
	work: v.optional(
		v.nullable(
			v.object({
				revision: v.number(),
				tags: v.array(
					v.object({
						id: v.string(),
						label: v.nullable(v.string()),
						detailed: v.boolean(),
						prediction: v.boolean(),
						/** Accepted by its model with no person (ADR 0031); `proposed_by` names the model. */
						auto_accepted: v.optional(v.boolean(), false),
						/** For a model's proposal, or a label it accepted, the model: its name, version and score. */
						proposed_by: v.optional(
							v.nullable(
								v.object({
									model: v.string(),
									version: v.nullable(v.string()),
									score: v.nullable(v.number()),
								}),
							),
							null,
						),
					}),
				),
				tags_cut: v.boolean(),
				proposals: v.number(),
				/** The beginning of the item's own text where its work holds it (a correction of its row's text). */
				text: v.nullish(v.string()),
			}),
		),
	),
	/** A listing's `include=judge`: the verdict on the item's submission of now, or null where no judge has read it.
	 *  Absent unless asked for. */
	judgement: v.optional(v.nullable(JudgementSchema)),
	/** A listing's `include=sampling`: what sampling knows of the item, or null where it knows nothing. Absent unless
	 *  asked for. */
	sampling: v.optional(v.nullable(ItemSamplingSchema)),
	/** Why the item was sent, where the send followed a sampling proposal; null for an item sent without one. */
	chosen: v.nullish(ChosenSchema),
});
export type TaskDetail = v.InferOutput<typeof TaskDetailSchema>;

/** One person's part in a project over all its items (the listing's `include=contributors`). */
export const ContributorSchema = v.object({
	principal: v.string(),
	submitted: v.number(),
	accepted: v.number(),
	changes_requested: v.number(),
	open: v.number(),
	reviewed: v.number(),
});
export type Contributor = v.InferOutput<typeof ContributorSchema>;

export const TaskListingSchema = v.object({
	counts: v.record(v.string(), v.number()),
	total: v.number(),
	terminal: v.number(),
	may_publish: v.boolean(),
	details: v.optional(v.array(TaskDetailSchema)),
	missing: v.optional(v.array(v.string())),
	/** How many items the filter matches, and how many each state holds under every other filter. */
	matched: v.optional(v.number(), 0),
	state_counts: v.optional(v.record(v.string(), v.number()), {}),
	/** Where this page starts in the filtered order, and where the `around` item sits (null: filtered out). */
	offset: v.optional(v.number(), 0),
	position: v.nullish(v.number()),
	/** The datasets the project's items come from, for the filter by dataset. */
	datasets: v.optional(v.array(v.string()), []),
	contributors: v.optional(v.array(ContributorSchema), []),
	/** With `include=waiting`: what of the project waits for the reader, each number that of the list it opens. */
	waiting: v.optional(
		v.object({
			to_label: v.number(),
			to_review: v.number(),
			labeled: v.number(),
			labeled_by_reader: v.number(),
		}),
	),
	/** With `include=judge`: the project's judge and how it has read the filter's items. */
	judge: v.optional(JudgeStateSchema),
	/** With `include=sampling`: the project's sampling and how many of the filter's items it has numbers for. */
	sampling: v.optional(SamplingStateSchema),
	people: PeopleSchema,
	/** A find-similar listing's: the item its items are like, the vectors compared (`<table>.<column>`) and the model
	 *  that made them, and how many of the dataset's rows nearest it were narrowed to the project's items. */
	similar: v.optional(
		v.object({
			task_id: v.string(),
			vectors: v.nullable(v.string()),
			model: v.nullable(v.string()),
			compared: v.number(),
			/** Why no item can be found like it (the dataset declares no vectors, or it holds none); empty when found. */
			reason: v.optional(v.string(), ''),
		}),
	),
});
export type TaskListing = v.InferOutput<typeof TaskListingSchema>;

/** One item sent into a project: where it comes from (its key path in a dataset) and what kind of media it is. */
export const SendItemSchema = v.object({
	source: v.object({
		kind: v.string(),
		keys: v.array(v.string()),
		where: v.optional(v.nullable(v.string())),
		/** The table of the dataset the item was read from, and the version of it: what a publish records it by
		 *  (`publish.py`). A null version is an honest "not captured"; a null table is the dataset's default search's. */
		table: v.optional(v.nullable(v.string())),
		dataset_version: v.optional(v.nullable(v.number())),
	}),
	media: v.object({
		kind: v.string(),
		image_url: v.optional(v.nullable(v.string())),
		media_url: v.optional(v.nullable(v.string())),
	}),
	/** PRE-ANNOTATIONS attached at send — the bulk-labeling payload, mirroring the service's
	 *  `PredictionShape`.
	 *
	 *  Declared for the same reason `dataset_version` above is, and it is worth the second telling:
	 *  valibot's `v.object` STRIPS what it does not declare, in SILENCE. A stripped prediction means
	 *  a bulk label posts 200, seeds every task, and carries nothing — the send looks like it worked
	 *  and every queued item is blank.
	 *
	 *  Deliberately NO `source`: the server stamps it (`BULK_SOURCE`), and a sender able to write it
	 *  could stamp `human` on items nobody looked at. */
	prediction: v.optional(
		v.array(
			v.object({
				shape_type: v.string(),
				label: v.string(),
			}),
		),
	),
});

export type SendItem = v.InferInput<typeof SendItemSchema>;

/** What sampling proposes to send (`POST /projects/{id}/sampling/proposals`): of the keys offered, the ones its
 *  strategy chose, each with why, and what it could not do. A send that names `proposal_id` is recorded against it. */
export const ProposalSchema = v.object({
	proposal_id: v.string(),
	project_id: v.string(),
	dataset: v.string(),
	proposed_by: v.string(),
	strategy: SamplingStrategySchema,
	chosen: v.array(
		v.object({
			key: v.string(),
			kind: v.picklist(['least_sure', 'least_alike']),
			score: v.number(),
			model: v.nullable(v.string()),
		}),
	),
	notes: v.optional(v.array(v.string()), []),
});
export type Proposal = v.InferOutput<typeof ProposalSchema>;

/** What a read of items' numbers found (`POST /projects/{id}/sampling/reads`): the scores and novelties it kept, the
 *  items a model is still to be asked about, and what it could not read, in plain sentences. */
export const SamplingReadsSchema = v.object({
	scored: v.array(SamplingSchema),
	measured: v.array(NoveltySchema),
	ask: v.array(v.string()),
	notes: v.optional(v.array(v.string()), []),
});
export type SamplingReads = v.InferOutput<typeof SamplingReadsSchema>;

/** What a send did: `sent` items, `created` of them new (a re-sent item is not duplicated). */
export const SendReceiptSchema = v.object({
	sent: v.number(),
	created: v.number(),
	/** How many of the items sent the project already held (by their id, or their unit), so added nothing. */
	already: v.optional(v.number(), 0),
	task_ids: v.array(v.string()),
});
export type SendReceipt = v.InferOutput<typeof SendReceiptSchema>;

const DraftSchema = v.object({
	task_id: v.string(),
	project_id: v.string(),
	author: v.string(),
	shapes: v.array(v.record(v.string(), v.unknown())),
	/** Typed edges between those shapes — what KIE and DocVQA are actually made of.
	 *
	 *  Declared here because valibot's `v.object` STRIPS unknown keys: without this line a link
	 *  round-tripped from the server would vanish on the way back into the client, which is the same
	 *  class of silent loss that made `template` invisible to the canvas before #35. */
	links: v.optional(
		v.array(v.object({ name: v.string(), from_shape: v.string(), to_shape: v.string() })),
		[],
	),
	revision: v.number(),
	origin: v.optional(v.string(), 'human'),
	/** The label format the draft is written in, which a reader checks (`@workbench/labeling/label-format`). */
	format_version: v.number(),
});

/** What an import did: shapes and links appended to the task's draft. */
export const DraftImportSchema = v.object({
	imported: v.number(),
	links: v.number(),
	draft: DraftSchema,
});
export type DraftImport = v.InferOutput<typeof DraftImportSchema>;

/** One direct grant on a project. `user` is the FGA string as STORED (`user:gina`) — a revoke has to
 *  send it back verbatim, and a prettified name that cannot round-trip is a trap. */
const MemberSchema = v.object({ user: v.string(), relation: v.string() });

export const MemberListSchema = v.object({
	members: v.array(MemberSchema),
	/** The rungs the API will grant, supplied by the SERVER so a UI never keeps a second copy of the
	 *  authorization model's ladder. */
	grantable: v.optional(v.array(v.string()), []),
	people: PeopleSchema,
	/** The deployment runs with authorization off (a local stack): everyone holds every role, so nobody is listed and
	 *  no role is granted or revoked. */
	authorization_off: v.optional(v.boolean(), false),
});
export type MemberList = v.InferOutput<typeof MemberListSchema>;

/** The people a manager may grant a role to by name (`GET /projects/{id}/members/candidates`): who holds a role on a
 *  project of this organisation the manager manages, and is known to the annotator by name. */
export const CandidatesSchema = v.object({
	people: v.array(v.object({ principal: v.string(), name: v.string() })),
	/** The set may be incomplete: someone not listed is granted by their typed principal. */
	truncated: v.optional(v.boolean(), false),
});
export type Candidates = v.InferOutput<typeof CandidatesSchema>;

/** One row addressed the way a task carries it: the viewer's `RowKey`, as its by-key door takes it. */
export interface RowKey {
	doc_id: string;
	keys: string[];
}

/** The rows of items of one dataset that were read from one table of it (null: its default search's). `dataset` null asks
 *  the viewer's own default. */
export interface RowsAsked {
	dataset: string | null;
	table: string | null;
	keys: RowKey[];
}

/** A corpus row as the viewer returns it: the declared display fields, untyped by design. */
export type CorpusRow = Record<string, unknown>;
