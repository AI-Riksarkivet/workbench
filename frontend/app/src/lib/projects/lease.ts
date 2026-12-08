/**
 * Honest lease presentation — the A2 contract, as pure functions.
 *
 * "A claimed task whose lease died is not the annotator's any more, and showing it as theirs
 * invites lost work". The server is the authority: a lease is a holder and an expiry, read as released once past it
 * against the database's clock, with no timer. The CLIENT must not display a lease past its expiry as held either.
 * These helpers derive the honest presentation from the task document and the current time; they decide nothing (the
 * backend refuses stale writes regardless).
 */
import type { TaskDetail } from '#lib/api/projects.types.ts';

export type LeaseView =
	| { kind: 'unheld' }
	/** Manager-assigned: `lease_expires_at` is null while claimed — it never expires. */
	| { kind: 'pinned'; assignee: string }
	| { kind: 'held'; assignee: string; secondsLeft: number; mine: boolean }
	/** The wall clock passed `lease_expires_at` but the server has not yet fired `lease_expired` —
	 *  shown as expired, NEVER as held: the claim is gone in every way that matters. */
	| { kind: 'expired'; assignee: string };

export function leaseView(
	task: Pick<TaskDetail, 'state' | 'assignee' | 'lease_expires_at'>,
	me: string | null,
	now: Date = new Date(),
): LeaseView {
	if (task.state !== 'claimed' || !task.assignee) return { kind: 'unheld' };
	if (!task.lease_expires_at) return { kind: 'pinned', assignee: task.assignee };
	const msLeft = new Date(task.lease_expires_at).getTime() - now.getTime();
	if (msLeft <= 0) return { kind: 'expired', assignee: task.assignee };
	return {
		kind: 'held',
		assignee: task.assignee,
		secondsLeft: Math.floor(msLeft / 1000),
		mine: me !== null && task.assignee === me,
	};
}

/** How long a claim has left, in words a person reads at a glance ("21 min left", "1 h 5 min left"), never a clock:
 *  whole minutes rounded down, so a claim is never said to hold more time than it does, and "under 1 min left" in its
 *  last minute. */
export function formatLease(secondsLeft: number): string {
	const s = Math.max(0, secondsLeft);
	if (s < 60) return 'under 1 min left';
	const minutes = Math.floor(s / 60);
	if (minutes < 60) return `${minutes} min left`;
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	return rest === 0 ? `${hours} h left` : `${hours} h ${rest} min left`;
}
