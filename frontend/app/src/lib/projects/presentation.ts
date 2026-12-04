/**
 * Pure presentation maps for the projects plane — kept out of components so the chip colours and
 * progress math are unit-testable and cannot fork per surface.
 */
import type { BadgeVariant } from '@riksarkivet/ui/badge';

import type { ProjectState, TaskState } from './types.ts';

/** State → badge variant. `publish_failed` is destructive on purpose: it is an operator condition
 *  with a retry action, not a neutral fact. */
export function projectStateVariant(state: ProjectState): BadgeVariant {
	switch (state) {
		case 'draft':
			return 'secondary';
		case 'labeling':
			return 'default';
		case 'frozen':
			return 'outline';
		case 'publishing':
			return 'warning';
		case 'published':
			return 'success';
		case 'publish_failed':
			return 'destructive';
		case 'archived':
			return 'secondary';
	}
}

/** Each task state in words, in sentence case: the CSS sets a label in capitals, the name keeps the words as written. */
export const STATE_LABELS: Record<TaskState, string> = {
	unassigned: 'Unassigned',
	claimed: 'Claimed',
	changes_requested: 'Changes requested',
	in_review: 'In review',
	accepted: 'Accepted',
	skipped: 'Skipped',
};

export function taskStateVariant(state: TaskState): BadgeVariant {
	switch (state) {
		case 'unassigned':
			return 'secondary';
		case 'claimed':
			return 'default';
		case 'in_review':
			return 'warning';
		case 'changes_requested':
			return 'destructive';
		case 'accepted':
			return 'success';
		case 'skipped':
			return 'outline';
	}
}

/** Terminal-vs-total off the project's derived counts — the landing card's progress bar. */
export function taskProgress(counts: Record<string, number>): { done: number; total: number } {
	const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
	const done = (counts['accepted'] ?? 0) + (counts['skipped'] ?? 0);
	return { done, total };
}

/** The human word for each event button. The EVENT names stay the machine's — this is labelling,
 *  not a second vocabulary: `fix_and_accept` must remain distinguishable from `accept`. */
export const EVENT_LABELS: Record<string, string> = {
	open: 'Open for labeling',
	freeze: 'Freeze',
	publish: 'Publish…',
	archive: 'Archive',
	send: 'Send items…',
	claim: 'Claim',
	assign: 'Assign…',
	save_draft: 'Save draft',
	submit: 'Submit for review',
	release: 'Release',
	skip: 'Skip',
	requeue: 'Requeue',
	accept: 'Accept',
	fix_and_accept: 'Fix & accept',
	request_changes: 'Send back…',
	reopen: 'Reopen',
};

/** A review's verdict as every surface words it (`review_action`): the table's "reviewed" column and the canvas's
 *  panel say the same thing of one item. */
export const VERDICTS: Record<string, string> = {
	accepted: 'accepted',
	fix_and_accept: 'fixed & accepted',
	request_changes: 'sent back',
};

/** What to do about a project read that failed, in the reader's terms. */
export const ANNOTATOR_HINT =
	'Try again. If it keeps failing, the annotator may be unavailable right now.';

/** What the reader holds on a project when the deployment runs with authorization off (`authorization_off` on the
 *  members read): no role is granted, because everyone holds every one. */
export const EVERY_ROLE =
	'Authorization is off in this deployment: everyone holds every role on this project, and no role is granted.';

/** The role the reader's permissions on a project amount to, highest first (the model's ladder:
 *  owner > manager > reviewer > annotator > viewer), and what it lets them do there. */
export function roleSummary(permissions: readonly string[]): string {
	const has = (p: string): boolean => permissions.includes(p);
	if (has('can_administer'))
		return 'You own this project: you manage it, and grant its owner and manager roles.';
	if (has('can_manage'))
		return 'You manage this project: you open, freeze and publish it, and grant its roles.';
	if (has('can_review'))
		return 'You review in this project: you label items and judge what others submit.';
	if (has('can_annotate')) return 'You annotate in this project: you claim items and label them.';
	return 'You can view this project; your role does not let you change it.';
}

/** A project page's screens, in the order its tabs and the sidebar list them: each one's `?tab=` and its name. */
export const PROJECT_SCREENS = [
	{ id: 'items', title: 'Items' },
	{ id: 'label', title: 'Label' },
	{ id: 'browse', title: 'Browse' },
	{ id: 'review', title: 'Review' },
	{ id: 'settings', title: 'Settings' },
	{ id: 'publish', title: 'Publish' },
] as const;
export type ProjectScreen = (typeof PROJECT_SCREENS)[number]['id'];

/** Why the Review screen holds nothing for this reader, or null when it is theirs: it lists the work waiting for a
 *  reviewer, so a reader without `can_review` is shown only this. */
export function reviewRefusal(permissions: readonly string[]): string | null {
	return permissions.includes('can_review')
		? null
		: "Reviewing is for this project's reviewers and managers.";
}

/** ``text`` as a sentence: its first letter upper-cased (a service's reason, written to follow a colon). */
export const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
