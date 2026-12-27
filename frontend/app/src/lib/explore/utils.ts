import type { SearchSpec } from '@workbench/explorer-api';
import type { Rows } from '@workbench/arrow/rows';
import { activeView } from '@workbench/explorer-api/descriptor';
import type { Row } from '@workbench/arrow/rows';

/** shadcn-svelte's standard `cn` helper: clsx for conditionals, twMerge for conflicts. */
export { cn } from '@ui-kit/core/utils';
/** Format seconds as `H:MM:SS` (or `M:SS` under an hour). */
export { formatClock as fmtTime } from '@workbench/timeline/clock';

/** Escape HTML special characters for safe innerHTML interpolation. */
function escapeHtml(s: string | null | undefined): string {
	return String(s ?? '').replace(
		/[&<>]/g,
		(c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c] ?? c,
	);
}

/** Lowercased content words from a Tantivy-style query. */
export function queryTerms(q: string): string[] {
	const stop = new Set(['and', 'or', 'not', 'near']);
	// `\w` excludes Unicode letters (ö/å/ä) even with /u — must use \p{L}.
	return (q.match(/[\p{L}\p{N}_]+/gu) ?? [])
		.map((t) => t.toLowerCase())
		.filter((t) => !stop.has(t));
}

/** Stable identity key for a row, composed from the dataset descriptor's
 *  identity key fields (replaces the old hardcoded doc/speech/chunk shape). */
export const hitKey = (h: Row): string => activeView().rowKey(h);

/** Each row's {@link hitKey}, read from the identity key columns of an answer rather than from a row object. */
export function rowKeysOf(rows: Rows): string[] {
	const columns = activeView().keyFields.map((field) => rows.texts(field));
	return Array.from({ length: rows.length }, (_, i) =>
		columns.map((column) => column[i] ?? '').join('|'),
	);
}

/**
 * Build a highlighter that wraps `terms` in <mark>…</mark> inside HTML-escaped
 * text. The match regex is compiled once here, so the returned function is cheap
 * to call per row/cell; its output is safe to inject with `{@html}`.
 */
export function makeHighlighter(terms: string[]): (text: string) => string {
	if (terms.length === 0) return escapeHtml;
	const pattern = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
	const re = new RegExp(`(${pattern})`, 'giu');
	return (text) =>
		escapeHtml(text).replace(
			re,
			'<mark class="bg-highlight/30 text-foreground rounded-sm">$1</mark>',
		);
}

/** What `caption` says that `title` has not: what follows the title where it begins with it, else the whole. */
export function pastTitle(caption: string, title: string): string {
	const rest = caption.slice(title.length);
	if (title === '' || !caption.startsWith(title) || /^[\p{L}\p{N}]/u.test(rest)) return caption;
	return rest.replace(/^[^\p{L}\p{N}]+/u, '');
}

/** What one item of a dataset is called, from its media kind: a recording, a video, else a document. */
export function mediaNoun(kind: 'video' | 'audio' | 'image' | 'none'): string {
	return kind === 'audio' ? 'recording' : kind === 'video' ? 'video' : 'document';
}

/** What an item that a search by several words finds does: it holds any of them, and the results are the best of those; null
 *  for one word or a phrase, which an item holds or does not, and for a search that ranks by closeness. */
export function heldWords({ q, mode, phrase, image, filters }: SearchSpec): string | null {
	if (image || mode !== 'fts' || phrase || q.trim().split(/\s+/).length < 2) return null;
	return `hold any of these words${filters?.length ? ' and meet the filters' : ''}`;
}
