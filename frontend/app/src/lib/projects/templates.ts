/**
 * The TEMPLATE GALLERY — full ontologies for the labeling tasks the workspace already composes
 * (finding 8: the annotator is a general multimodal tool, and templates are its organizing
 * mechanism, the way Label Studio's labeling configs are).
 *
 * A template is a COMPLETE `LabelOntology`: per-class tools, typed attributes, relations,
 * `allow_empty` — everything the create dialog's free-form path cannot author (it applies one
 * uniform tool list to every typed name). Picking one seeds the whole contract; the enforceable
 * document is still the ontology itself, validated server-side at create and enforced at submit.
 *
 * Every workspace surface here is driven by the ontology alone, so each template IS a layout
 * choice too: `tag` classes grow the classification bar, `text` classes the span surfaces,
 * relations the link rail, attributes the inspector's editor — no template-specific code.
 */

export interface TemplateAttr {
	name: string;
	type: 'free' | 'int' | 'enum' | 'bool';
	choices?: string[];
	required?: boolean;
}

export interface TemplateClass {
	name: string;
	/** What it means and when to use it: a start for the project's own words. */
	meaning?: string;
	tools: string[];
	/** This class's regions carry TRANSCRIBED TEXT (the row's `text` facet) — an OCR paragraph
	 *  does, a detection box does not. Neither a tool (a span INTO text is) nor an attribute
	 *  (typed side-fields): it is the primary content column, declared per class. */
	transcribe?: boolean;
	attributes?: TemplateAttr[];
	required?: boolean;
}

export interface ProjectTemplate {
	id: string;
	name: string;
	description: string;
	ontology: {
		kind: string;
		classes: TemplateClass[];
		relations?: {
			name: string;
			from_classes: string[];
			to_classes: string[];
			required?: boolean;
		}[];
		allow_empty?: boolean;
	};
}

const READING_ORDER: TemplateAttr = { name: 'order', type: 'int' };

export const PROJECT_TEMPLATES: readonly ProjectTemplate[] = [
	{
		id: 'ocr-layout',
		name: 'OCR / HTR layout + transcription',
		description:
			'Layout regions with per-class tools, transcription per region, entity spans into the text, reading order, and page-level condition tags — the composite document task.',
		ontology: {
			kind: 'ocr-layout',
			classes: [
				{
					name: 'header',
					meaning: 'A heading or running title, set apart from the text under it.',
					tools: ['bbox'],
					transcribe: true,
					attributes: [READING_ORDER],
				},
				{
					name: 'paragraph',
					meaning: 'One block of running text, drawn around its lines.',
					tools: ['polygon', 'bbox'],
					transcribe: true,
					required: true,
					attributes: [
						READING_ORDER,
						{ name: 'script', type: 'enum', choices: ['blackletter', 'cursive', 'print'] },
						{ name: 'crossed-out', type: 'bool' },
					],
				},
				{
					name: 'marginalia',
					meaning: 'A note written in the margin, beside the text it belongs to.',
					tools: ['polygon', 'bbox'],
					transcribe: true,
					attributes: [READING_ORDER],
				},
				{
					name: 'page-number',
					meaning: 'The page or folio number.',
					tools: ['bbox'],
					transcribe: true,
					attributes: [READING_ORDER],
				},
				{
					name: 'person',
					meaning: 'A person named in the text, with their title.',
					tools: ['text'],
				},
				{
					name: 'place',
					meaning: 'A town, parish, country or other place named in the text.',
					tools: ['text'],
				},
				{
					name: 'damaged',
					meaning: 'Part of the page is torn, stained or missing.',
					tools: ['tag'],
				},
				{
					name: 'faded-ink',
					meaning: 'Some of the writing is too pale to read with ease.',
					tools: ['tag'],
				},
			],
			relations: [{ name: 'annotates', from_classes: ['marginalia'], to_classes: ['paragraph'] }],
		},
	},
	{
		id: 'object-detection',
		name: 'Object detection',
		description: 'Boxes with a closed class set — the plain detection task.',
		ontology: {
			kind: 'object-detection',
			classes: [
				{ name: 'stamp', meaning: 'An inked or printed stamp, whole or partial.', tools: ['bbox'] },
				{ name: 'signature', meaning: 'A name signed by hand.', tools: ['bbox'] },
				{ name: 'seal', meaning: 'A wax or paper seal, broken ones too.', tools: ['bbox'] },
			],
		},
	},
	{
		id: 'image-segmentation',
		name: 'Segmentation',
		description: 'Polygon/mask instances; the brush and SAM click-to-segment both apply.',
		ontology: {
			kind: 'image-segmentation',
			classes: [
				{
					name: 'region',
					meaning: 'One thing on the page, outlined along its edge.',
					tools: ['polygon', 'mask'],
				},
				{
					name: 'illustration',
					meaning: 'A drawing, a print or a photograph.',
					tools: ['polygon', 'mask'],
				},
			],
		},
	},
	{
		id: 'image-classification',
		name: 'Classification (whole item)',
		description:
			'Item-level choices as the chip bar over any modality — multilabel; the Choices question.',
		ontology: {
			kind: 'image-classification',
			classes: [
				{ name: 'letter', meaning: 'Written by one person to another.', tools: ['tag'] },
				{ name: 'form', meaning: 'Printed, with fields filled in.', tools: ['tag'] },
				{ name: 'map', meaning: 'A map or a plan.', tools: ['tag'] },
				{ name: 'photograph', meaning: 'A photograph, on its own or mounted.', tools: ['tag'] },
			],
			allow_empty: true,
		},
	},
	{
		id: 'token-classification',
		name: 'NER / token classification',
		description:
			'Entity spans into the document text — the doccano interaction, digit hotkeys included.',
		ontology: {
			kind: 'token-classification',
			classes: [
				{
					name: 'person',
					meaning: 'A person named in the text, with their title.',
					tools: ['text'],
				},
				{
					name: 'place',
					meaning: 'A town, parish, country or other place named in the text.',
					tools: ['text'],
				},
				{ name: 'date', meaning: 'A day, month or year, however it is written.', tools: ['text'] },
				{
					name: 'organisation',
					meaning: 'An authority, a company or an association named in the text.',
					tools: ['text'],
				},
			],
		},
	},
	{
		id: 'document-question-answering',
		name: 'DocQA / key information',
		description: 'Question and value regions linked by a typed relation — KIE and document VQA.',
		ontology: {
			kind: 'document-question-answering',
			classes: [
				{
					name: 'question',
					meaning: 'What is asked, or the name of a field.',
					tools: ['bbox', 'text'],
					transcribe: true,
				},
				{ name: 'value', meaning: 'What answers it.', tools: ['bbox', 'text'], transcribe: true },
			],
			relations: [
				{ name: 'answers', from_classes: ['question'], to_classes: ['value'], required: true },
			],
		},
	},
	{
		id: 'reading-order',
		name: 'Reading order',
		description:
			'Line regions carrying a required order — the lane reads in declared order, not geometry.',
		ontology: {
			kind: 'reading-order',
			classes: [
				{
					name: 'line',
					meaning: 'One line of writing, numbered in the order it is read.',
					tools: ['bbox'],
					transcribe: true,
					attributes: [{ ...READING_ORDER, required: true }],
				},
			],
		},
	},
];

export const templateById = (id: string): ProjectTemplate | undefined =>
	PROJECT_TEMPLATES.find((t) => t.id === id);
