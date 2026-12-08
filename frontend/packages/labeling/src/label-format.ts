/**
 * The label format's version, as the annotator stamps it in the schema metadata of the wire table the canvas reads, on
 * each draft and on every published table (`annotator.projects.label_format`, `docs/PUBLISHED-LABELS.md`). A change to
 * the format's content moves it, so the page reads only a table of the format it was built for.
 *
 * `label-format.json` is this page's copy of the annotator's version and key, held equal to them by the annotator's
 * suite (`services/annotator/tests/test_annotate_versions.py`).
 */
import format from './label-format.json' with { type: 'json' };

/** The label format this page reads, as a draft names it in its `format_version`. */
export const LABEL_FORMAT_VERSION: number = format.version;

/** The schema metadata naming this page's label format, as a table of the format carries it. */
export const LABEL_FORMAT: Readonly<Record<string, string>> = {
	[format.key]: String(format.version),
};

/** Why a table (by its schema metadata) or a draft (by its `format_version`) of the label format is not one this page
 *  reads, since it names no version or another, or null when it names this page's. */
export function labelFormatRefusal(named: ReadonlyMap<string, string> | number): string | null {
	const version = typeof named === 'number' ? String(named) : named.get(format.key);
	if (version === undefined) return `names no label format version (${format.key})`;
	if (version !== String(format.version))
		return `is label format ${version}, and this page reads label format ${format.version}: reload the page`;
	return null;
}
