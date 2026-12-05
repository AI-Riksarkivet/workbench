/**
 * Annotation history — who saved a task's work, when, and what it held. Framework-agnostic (no Svelte): parses a
 * unit's history of saves (the annotator's bounded history of the task's draft) and diffs a past save's rows against
 * the current rows by id; the app reads both through the page's store (`#lib/api/annotations.api.ts`). The compare-versions panel is a thin view over this. See the annotator's
 * `/versions` door and its `?version` read.
 */
import type { Table } from 'apache-arrow';

export interface AnnotationVersion {
	version: number;
	timestamp: string;
	/** Who saved it. */
	author: string;
	/** The name the author last wrote under in the annotator, where one is kept; null otherwise. */
	authorName: string | null;
	count: number;
}

/** Parsed at the wire (#94), not cast: a drifted /versions answer must fail with a named error,
 *  not render an empty-looking history over a unit that has one. Hand-rolled rather than valibot
 *  because this package deliberately carries no valibot dependency (arrow + explorer-api only). */
export function parseVersions(raw: unknown): AnnotationVersion[] {
	if (!Array.isArray(raw)) throw new Error('versions answered a non-array body');
	return raw.map((entry: unknown, i) => {
		if (entry === null || typeof entry !== 'object') {
			throw new Error(`versions[${i}] is not an object`);
		}
		const e = entry as {
			version?: unknown;
			timestamp?: unknown;
			author?: unknown;
			author_name?: unknown;
			count?: unknown;
		};
		if (
			typeof e.version !== 'number' ||
			typeof e.timestamp !== 'string' ||
			typeof e.author !== 'string' ||
			typeof e.count !== 'number' ||
			(e.author_name != null && typeof e.author_name !== 'string')
		) {
			throw new Error(`versions[${i}] has a drifted shape`);
		}
		return {
			version: e.version,
			timestamp: e.timestamp,
			author: e.author,
			authorName: typeof e.author_name === 'string' ? e.author_name : null,
			count: e.count,
		};
	});
}

/** The review-visible fields a diff compares (geometry moves are not "review" changes). */
export interface RowSig {
	label: string;
	status: string;
	shape: string;
	group: string;
	text: string;
}

/** A stable signature of a row's reviewable content — equal signatures ⇒ no change.
 *  JSON-encode the field array so it's provably injective: no separator to collide
 *  ("ab","" vs "a","b" encode differently) and any value (quotes, control chars) is safe. */
export function rowSignature(r: RowSig): string {
	return JSON.stringify([
		r.label ?? '',
		r.status ?? '',
		r.shape ?? '',
		r.group ?? '',
		r.text ?? '',
	]);
}

/** A version's rows as id→signature, the shape {@link diffSignatures} compares. */
export function signaturesOf(table: Table): Map<string, string> {
	const sigs = new Map<string, string>();
	for (const row of table.toArray()) {
		const r = row as Record<string, unknown>;
		sigs.set(
			String(r.id),
			rowSignature({
				label: String(r.label ?? ''),
				status: String(r.status ?? ''),
				shape: String(r.shape_type ?? ''),
				group: String(r.group ?? ''),
				text: String(r.text ?? ''),
			}),
		);
	}
	return sigs;
}

export interface RowDiff {
	added: string[]; // present now, absent in the past version
	removed: string[]; // present then, absent now
	changed: string[]; // present in both, reviewable content differs
}

/** Diff a PAST version (id→sig) against the CURRENT rows (id→sig). */
export function diffSignatures(past: Map<string, string>, current: Map<string, string>): RowDiff {
	const added: string[] = [];
	const removed: string[] = [];
	const changed: string[] = [];
	for (const [id, sig] of current) {
		if (!past.has(id)) added.push(id);
		else if (past.get(id) !== sig) changed.push(id);
	}
	for (const id of past.keys()) if (!current.has(id)) removed.push(id);
	return { added, removed, changed };
}
