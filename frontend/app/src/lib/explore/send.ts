/**
 * Turning a selection (a dataset's search results, or a region of its atlas) into items sent to a project. Pure, so the
 * rules that decide what a project receives are pinned without a page; the dangerous one is the partial selection.
 */
import {
	MARKS_OF,
	toolsTake,
	type MediaKind,
	type ShapeType,
} from '@workbench/labeling/shape-types';
import type { SendItem } from '#lib/api/projects.types.ts';

/** The annotator's own bound on one send (`SendItemsRequest.items`, `max_length=1000`); a send of more is refused. */
export const SEND_TASK_CAP = 1000;

/** The pre-annotation a bulk label attaches: ONE whole-item tag, since a region of a map has no geometry to draw. No
 *  `source`: the annotator stamps it, and a sender able to write it could mark items nobody looked at as human work.
 *  Absent when no label was chosen, which sends the items blank for someone to draw on. */
export function predictionFor(label: string): { shape_type: string; label: string }[] | undefined {
	const name = label.trim();
	return name ? [{ shape_type: 'tag', label: name }] : undefined;
}

/**
 * Why this selection cannot be sent, or `null` when it can.
 *
 * The atlas lists a selection's rows capped while it reports the TRUE selection size, so a lasso over five thousand
 * points lists a thousand. Sending the listed rows would queue a fifth of what was selected and report success, while
 * the count on screen said five thousand: refused, with both numbers. Checked apart from the cap, so changing either
 * bound cannot silently truncate a send.
 */
export function sendRefusal(opts: {
	fetched: number;
	total: number;
	cap?: number;
	projectChosen?: boolean;
}): string | null {
	const { fetched, total, cap = SEND_TASK_CAP, projectChosen = true } = opts;
	if (total === 0) return 'Search, or select a region of the atlas, to have items to send.';
	if (total > cap) {
		return `${total.toLocaleString()} items selected exceeds the ${cap.toLocaleString()} one send takes: narrow the selection.`;
	}
	if (fetched < total) {
		return `Only ${fetched.toLocaleString()} of ${total.toLocaleString()} selected items have loaded: narrow the selection so all of them can be sent.`;
	}
	if (!projectChosen) return 'Choose a project to send to.';
	return null;
}

/** The kinds of mark a new project's classes may be made with, for items of this media, the one they are most often
 *  marked by first: what its canvas can draw and no other, since a class nobody can mark is one no item is ever given. */
export function marksOf(media: SendSource['mediaKind']): readonly ShapeType[] {
	switch (media) {
		case 'none':
			return ['text', 'tag'];
		case 'audio':
			return ['segment', 'tag', 'text'];
		case 'video':
			return ['bbox', 'segment', 'tag', 'text'];
		case 'image':
			return ['bbox', 'polygon', 'mask', 'tag', 'text'];
	}
}

/** The kind of media an item sent from there is: a dataset of text rows sends `text`. */
const kindOf = (media: SendSource['mediaKind']): MediaKind => (media === 'none' ? 'text' : media);

/** Items of each kind of media, and labels of each kind of mark, as a sentence names several of them. */
const ITEMS: Record<MediaKind, string> = {
	image: 'pictures',
	audio: 'recordings',
	video: 'films',
	text: 'texts',
};
const MARKS: Record<string, string> = {
	bbox: 'rectangles',
	polygon: 'polygons',
	mask: 'masks',
	keypoint: 'points',
	polyline: 'lines',
	segment: 'segments',
	tag: 'tags',
	text: 'spans of text',
} satisfies Record<ShapeType, string>;

/** What `classes`, a project's that may be chosen, are marked as, where none of them can mark items of this media
 *  (`items`, in a word), or null when one can: the annotator's own rule (`annotator.projects.ontology.unmarkable`), said
 *  before a send is made. Classes marked alike are said alike, whatever order their tools are in. */
export function cannotMark(
	classes: readonly { tools: readonly string[] }[],
	media: SendSource['mediaKind'],
): { marked: string; items: string } | null {
	const kind = kindOf(media);
	if (
		classes.length === 0 ||
		classes.some((c) => MARKS_OF[kind].some((shape) => toolsTake(c.tools, shape)))
	)
		return null;
	const marked = [...new Set(classes.flatMap((c) => c.tools))]
		.map((tool) => MARKS[tool] ?? tool)
		.sort();
	return {
		marked: new Intl.ListFormat('en', { type: 'conjunction' }).format(marked),
		items: ITEMS[kind],
	};
}

/** The key path of each row, joined as every key the explorer builds is (`DatasetView.keyPath`, each part
 *  percent-encoded), de-duplicated (two tasks for one item is two people labelling it), and blank ones dropped. */
export function selectionKeys<T>(rows: readonly T[], keyPath: (row: T) => string[]): string[] {
	return [...new Set(rows.map((row) => keyPath(row).join('/')).filter(Boolean))];
}

/** Where a send's items come from: the dataset, the table of it they were read from and its version when captured (what a
 *  publish records them by; null is an honest "not captured"), and the kind of media its rows carry. */
export interface SendSource {
	dataset: string;
	table: string | null;
	version: number | null;
	mediaKind: 'image' | 'audio' | 'video' | 'none';
}

/** The items of a send: one per key, with the bulk label when one was chosen. The media is named by its kind alone (a
 *  dataset of text rows sends `text`): the viewer signs a task's picture from its key, never from a link the sender
 *  supplies. */
export function sendItemsFor(keys: readonly string[], from: SendSource, label: string): SendItem[] {
	const prediction = predictionFor(label);
	const kind = kindOf(from.mediaKind);
	return keys.map((key) => ({
		source: {
			kind: 'chunks',
			keys: [key],
			where: from.dataset,
			table: from.table,
			dataset_version: from.version,
		},
		media: { kind },
		...(prediction ? { prediction } : {}),
	}));
}

/** The keys a send carries while a sampling proposal is shown: the proposed ones the person left ticked, and with
 *  ``everyCandidate`` the candidates the proposal did not choose too; a proposed item the person unticked is never sent.
 *  With no proposal, every candidate. */
export function keysToSend(
	keys: readonly string[],
	proposal: {
		chosen: ReadonlySet<string>;
		ticked: ReadonlySet<string>;
		everyCandidate: boolean;
	} | null,
): string[] {
	if (proposal === null) return [...keys];
	return keys.filter(
		(key) => proposal.ticked.has(key) || (proposal.everyCandidate && !proposal.chosen.has(key)),
	);
}

/** What each row of a selection is called, by its key path joined as `selectionKeys` joins it: the names a dialog
 *  shows its candidates by in place of their keys. */
export function namesByKey<T>(
	rows: readonly T[],
	keyPath: (row: T) => string[],
	name: (row: T) => string,
): Map<string, string> {
	return new Map(rows.map((row) => [keyPath(row).join('/'), name(row)]));
}
