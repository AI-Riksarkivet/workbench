/**
 * What the Results panel's search is set to before it runs: the mode, the match style, the result count, reranking,
 * the hybrid balance, the query and an attached image. One instance per Results panel, which the search row
 * (`search-bar.svelte`), the Settings in its More menu (`search-settings.svelte`) and its Help (`help-popover.svelte`)
 * share, so each control lives where the toolbar puts it and they still build one search (`build`).
 *
 * `kind` (Keyword, Vector, Hybrid, Scene, or a declared vector space's key) maps to the backend mode; `style` (loose,
 * phrase, fuzzy) only matters when keyword is involved. The internal values stay 'meaning'/'both' for the modes
 * semantic/hybrid.
 */
import type { SearchMode, SearchSpec } from '@workbench/explorer-api';

/** Help's examples, each one click from running; also the words of `SearchDials.summary`. */
export const EXAMPLES = {
	keyword: {
		label: 'Keyword',
		example: 'harbour',
		explain:
			'Match rows that CONTAIN your words, in any order. The index stems words in the language the dataset declares, so inflections match too.',
	},
	phrase: {
		label: 'Phrase',
		example: 'harbour master',
		explain: 'Words must appear in this EXACT order, side by side.',
	},
	fuzzy: {
		label: 'Fuzzy',
		example: 'harbuor',
		explain:
			'Like Keyword but allows up to 2 letter typos per word — useful when unsure of spelling.',
	},
	meaning: {
		label: 'Vector',
		example: 'shipping',
		explain: 'Vector search: finds rows that are ABOUT the topic, even without those exact words.',
	},
	both: {
		label: 'Hybrid',
		example: 'ships at dawn',
		explain: 'Run Keyword (FTS) AND Vector together, fuse the rankings. Recommended default.',
	},
	scene: {
		label: 'Scene',
		example: 'people holding signs',
		explain:
			'Searches the caption written for each FRAME: finds items by what is visible, described in words. Complements Image search, which matches the pixels.',
	},
} satisfies Record<string, { label: string; example: string; explain: string }>;

/** The kinds of picture the search service reads (its `encoders/image.py`). */
export const PICTURE_TYPES = [
	'image/jpeg',
	'image/png',
	'image/webp',
	'image/avif',
	'image/gif',
	'image/bmp',
	'image/tiff',
];

export class SearchDials {
	kind = $state('keyword');
	/** For the Scene kind: search the caption field by meaning (vector) or keyword (BM25). */
	sceneMethod = $state('vector');
	style = $state('loose');
	rerank = $state(false);
	rerankN = $state('20');
	resultN = $state('100');
	/** Hybrid blend: 0 = pure FTS, 100 = pure vector; null = parameter-free RRF. */
	weightPct = $state<number | null>(null);
	q = $state('');
	/** Optional separate text for the VECTOR leg of hybrid; falls back to `q`. */
	qVec = $state('');
	imageFile = $state<File | null>(null);
	/** Why the file last given is not searched with, until another is given or a search is run. */
	refusedFile = $state<string | null>(null);

	constructor(spec: SearchSpec) {
		this.adopt(spec);
	}

	/** The ONE spec-to-dials mapping: at the start and whenever the spec is replaced from outside (a saved search
	 *  applied, a link, an atlas flow), so the dials show what will run. */
	adopt(s: SearchSpec): void {
		this.kind =
			s.mode === 'semantic'
				? 'meaning'
				: s.mode === 'scene' || s.mode === 'scene_fts'
					? 'scene'
					: s.mode === 'fts'
						? 'keyword'
						: 'both';
		this.sceneMethod = s.mode === 'scene_fts' ? 'fts' : 'vector';
		this.style = s.phrase ? 'phrase' : s.fuzziness === 2 ? 'fuzzy' : 'loose';
		this.rerank = s.rerank ?? false;
		this.rerankN = String(s.rerankN ?? 20);
		this.resultN = String(s.n ?? 100);
		this.weightPct =
			s.weight === undefined || s.weight === null ? null : Math.round(s.weight * 100);
		this.q = s.q;
		this.qVec = s.qVec ?? '';
		this.imageFile = s.image ?? null;
		this.refusedFile = null;
	}

	/** Search with `file`, or say why not. The service judges one whose kind the browser does not know. */
	attach(file: File): void {
		const picture = file.type === '' || PICTURE_TYPES.includes(file.type);
		if (picture) this.imageFile = file;
		this.refusedFile = picture
			? null
			: `${file.name} is no picture to search with: use a JPEG, PNG, WebP, AVIF, GIF, BMP or TIFF.`;
	}

	get #hasText(): boolean {
		return this.q.trim() !== '' || this.qVec.trim() !== '';
	}

	/** The search the dials make, keeping the filters `spec` carries; `imageSpace` is the mode an image alone runs. */
	build(spec: SearchSpec, imageSpace: string | null): SearchSpec {
		let mode: SearchMode;
		const keywordInvolved = this.kind === 'keyword' || this.kind === 'both';
		// Image and any text: the three-way "all" (FTS, text vector, frame vector). Image alone: visual. Else the dial.
		if (this.imageFile && this.#hasText) mode = 'all';
		else if (this.imageFile) mode = imageSpace ?? 'visual';
		else if (this.kind === 'meaning') mode = 'semantic';
		else if (this.kind === 'scene') mode = this.sceneMethod === 'fts' ? 'scene_fts' : 'scene';
		else if (this.kind === 'both') mode = 'hybrid';
		else if (this.kind === 'keyword') mode = 'fts';
		else mode = this.kind; // a declared vector space's key, searched by its own mode
		return {
			q: this.q.trim(),
			qVec: this.qVec.trim() || undefined,
			mode,
			phrase: keywordInvolved && this.style === 'phrase',
			fuzziness: keywordInvolved && this.style === 'fuzzy' ? 2 : 0,
			rerank: this.rerank,
			rerankN: this.rerank ? Number(this.rerankN) : undefined,
			weight: this.kind === 'both' && this.weightPct !== null ? this.weightPct / 100 : undefined,
			n: Number(this.resultN) || 30,
			image: this.imageFile,
			// The filters are the Filters popover's, on `spec`, the topic chosen in the tree among them: a new search
			// keeps them, and each leaves by its own remove, Clear all, or (the topic) the tree.
			filters: spec.filters,
			where: spec.where,
			prefilter: spec.prefilter,
			topic: spec.topic,
		};
	}

	/** Set the dials to one of Help's examples. */
	pick(key: string, example: string): void {
		if (key === 'phrase' || key === 'fuzzy') {
			this.kind = 'keyword';
			this.style = key;
		} else if (key === 'meaning') this.kind = 'meaning';
		else if (key === 'scene') this.kind = 'scene';
		else if (key === 'both') {
			this.kind = 'both';
			this.style = 'loose';
		} else {
			this.kind = 'keyword';
			this.style = 'loose';
		}
		this.q = example;
	}

	/** What the search set up here does, in a sentence. */
	get summary(): string {
		if (this.imageFile)
			return this.#hasText
				? 'Your picture and your words together: rows that hold the words, rows about them, and frames that look like the picture.'
				: 'Your picture alone: frames that look like it. Type words too, and both are searched for.';
		if (this.kind === 'scene') return EXAMPLES.scene.explain;
		if (this.kind === 'meaning') return EXAMPLES.meaning.explain;
		if (this.kind === 'both')
			return `Hybrid: ${EXAMPLES.keyword.explain} Plus: ${EXAMPLES.meaning.explain}`;
		if (this.style === 'phrase') return EXAMPLES.phrase.explain;
		if (this.style === 'fuzzy') return EXAMPLES.fuzzy.explain;
		return EXAMPLES.keyword.explain;
	}
}
