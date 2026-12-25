/**
 * Which publishes of labels are shown on a dataset's items, as an address and a saved view name them: each by its own id,
 * which says nothing of whose it is to whoever is sent the link, two at the most, since two are what a line and a fill
 * tell apart. What is read is only checked for being such an id: which publish it is, and whether the reader may read it,
 * the list of those they may read answers (`#lib/api/labels.api.ts`). Pure.
 */

/** The address's parameter, once per publish. */
export const LABELS_PARAM = 'labels';
/** How many publishes are drawn at once, and the most the viewer's door is asked to look for (`MOST_SOUGHT`). */
export const MOST_SHOWN = 2;
/** A publish's id, as the viewer's door takes one (`workbench.published_labels.PUBLISH_ID_PATTERN`). */
const PUBLISH_ID = /^[A-Za-z0-9-]{1,64}$/;

const isPublishId = (value: unknown): value is string =>
	typeof value === 'string' && PUBLISH_ID.test(value);

/** The publishes `values` name, and why some were left out. */
export function readPublishIds(values: readonly unknown[]): {
	ids: string[];
	problem: string | null;
} {
	const named = [...new Set(values.filter(isPublishId))];
	return {
		ids: named.slice(0, MOST_SHOWN),
		problem: values.every(isPublishId)
			? named.length > MOST_SHOWN
				? `${named.length} publishes are named, and ${MOST_SHOWN} can be shown at once`
				: null
			: 'a publish is not named in a way this workbench can read',
	};
}
