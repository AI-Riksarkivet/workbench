/**
 * Pure presentation maps for the projects plane — kept out of components so the marks' tones and
 * progress math are unit-testable and cannot fork per surface.
 */
import type { StatusMarkTone } from '@ui-kit/core/status-mark';

import type { ProjectState, TaskState } from '#lib/api/projects.types.ts';

/** A project's roles, the model's ladder from the top (`model.fga`). */
type Role = 'owner' | 'manager' | 'reviewer' | 'annotator' | 'viewer';

/** Each role in words, in sentence case, as its badge and the role picker name it. */
const ROLE_LABELS: Record<Role, string> = {
	owner: 'Owner',
	manager: 'Manager',
	reviewer: 'Reviewer',
	annotator: 'Annotator',
	viewer: 'Viewer',
};

const isRole = (relation: string): relation is Role => Object.hasOwn(ROLE_LABELS, relation);

/** A role's words from the relation the members door answers, an open string on the wire: one the ladder does not
 *  name is shown as itself. */
export function roleLabel(relation: string): string {
	return isRole(relation) ? ROLE_LABELS[relation] : relation;
}

/** Each project state in words, in sentence case, as its badge names it. */
export const PROJECT_STATE_LABELS: Record<ProjectState, string> = {
	draft: 'Draft',
	labeling: 'Labeling',
	frozen: 'Labeling closed',
	publishing: 'Publishing',
	published: 'Published',
	publish_failed: 'Publish failed',
	archived: 'Archived',
};

/** A project's state as the status bar says it, and the tone of its mark there and wherever the state stands. */
export const PROJECT_STATE_STATUS: Record<
	ProjectState,
	{ text: string; tone: NonNullable<StatusMarkTone> }
> = {
	draft: { text: 'Project in draft', tone: 'neutral' },
	labeling: { text: 'Project open for labeling', tone: 'accent' },
	frozen: { text: 'Project closed for labeling', tone: 'neutral' },
	publishing: { text: 'Project publishing', tone: 'warning' },
	published: { text: 'Project published', tone: 'success' },
	publish_failed: { text: 'Project: publish failed', tone: 'destructive' },
	archived: { text: 'Project archived', tone: 'neutral' },
};

/** Each task state in words, in sentence case. */
export const STATE_LABELS: Record<TaskState, string> = {
	unassigned: 'Unassigned',
	claimed: 'Claimed',
	changes_requested: 'Changes requested',
	in_review: 'In review',
	accepted: 'Accepted',
	skipped: 'Skipped',
};

/** The tone of each task state's mark, the same in a row, on a card and in the strip that filters by it. */
export const STATE_TONES: Record<TaskState, NonNullable<StatusMarkTone>> = {
	unassigned: 'neutral',
	claimed: 'accent',
	changes_requested: 'destructive',
	in_review: 'warning',
	accepted: 'success',
	skipped: 'neutral',
};

/** Terminal-vs-total off the project's derived counts — the landing card's progress bar. */
export function taskProgress(counts: Record<string, number>): { done: number; total: number } {
	const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
	const done = (counts['accepted'] ?? 0) + (counts['skipped'] ?? 0);
	return { done, total };
}

/** The events a person fires on a project or a task, as the machines name them (`annotator.projects.machines`). */
type PersonEvent =
	| 'open'
	| 'freeze'
	| 'publish'
	| 'abandon_publish'
	| 'archive'
	| 'send'
	| 'claim'
	| 'assign'
	| 'save_draft'
	| 'submit'
	| 'release'
	| 'skip'
	| 'requeue'
	| 'accept'
	| 'fix_and_accept'
	| 'request_changes'
	| 'reopen';

/** The human word for each event button. The EVENT names stay the machine's — this is labelling,
 *  not a second vocabulary: `fix_and_accept` must remain distinguishable from `accept`. */
export const EVENT_LABELS: Record<PersonEvent, string> = {
	open: 'Open for labeling',
	freeze: 'Close labeling',
	publish: 'Publish…',
	abandon_publish: 'Abandon publish',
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

/** Where a submission lands: with a reviewer, accepted at once, or either, item by item. */
export type Lands = 'review' | 'accepted' | 'either';

/** Where a submission of `tasks` lands. Each keeps from its send whether the project asked for a review then. */
export function landsIn(tasks: readonly { review_required: boolean }[]): Lands {
	const asking = tasks.filter((task) => task.review_required).length;
	if (asking === tasks.length) return 'review';
	return asking === 0 ? 'accepted' : 'either';
}

const SUBMIT_LABELS: Record<Lands, string> = {
	review: EVENT_LABELS.submit,
	accepted: 'Submit and accept',
	either: 'Submit',
};

const isPersonEvent = (event: string): event is PersonEvent => Object.hasOwn(EVENT_LABELS, event);

/** An event's button words from a `legal_events` entry, an open string on the wire (the doors answer what the machines
 *  allow, and a machine may grow an event before the app does): the one place an unnamed event is shown as itself. `lands` is where a
 *  submission of the items it is offered on goes. */
export function eventLabel(event: string, lands: Lands = 'review'): string {
	if (event === 'submit') return SUBMIT_LABELS[lands];
	return isPersonEvent(event) ? EVENT_LABELS[event] : event;
}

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

/** The role the reader's permissions on a project amount to, in a word (`roleSummary` says what it lets them do). */
export function roleWord(permissions: readonly string[]): string {
	const has = (p: string): boolean => permissions.includes(p);
	if (has('can_administer')) return ROLE_LABELS.owner;
	if (has('can_manage')) return ROLE_LABELS.manager;
	if (has('can_review')) return ROLE_LABELS.reviewer;
	return has('can_annotate') ? ROLE_LABELS.annotator : ROLE_LABELS.viewer;
}

/** What a project's own transition did, once it is done, as its outcome is told. */
export const PROJECT_EVENT_DONE: Record<string, string> = {
	open: 'Open for labeling',
	freeze: 'Labeling closed',
	archive: 'Archived',
};

/** The role the reader's permissions on a project amount to, highest first (the model's ladder:
 *  owner > manager > reviewer > annotator > viewer), and what it lets them do there. */
export function roleSummary(permissions: readonly string[]): string {
	const has = (p: string): boolean => permissions.includes(p);
	if (has('can_administer'))
		return 'You own this project: you manage it, and grant its owner and manager roles.';
	if (has('can_manage'))
		return 'You manage this project: you open it, close its labeling, publish it, and grant its roles.';
	if (has('can_review'))
		return 'You review in this project: you label items and check what others submit.';
	if (has('can_annotate')) return 'You annotate in this project: you claim items and label them.';
	return 'You can view this project; your role does not let you change it.';
}

/** ``text`` as a sentence: its first letter upper-cased (a service's reason, written to follow a colon). */
export const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
