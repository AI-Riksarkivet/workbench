import type { Contributor } from '#lib/api/projects.types.ts';

/**
 * How much of a person's decided work was accepted: of the items they submitted that are accepted (by a review, or
 * where the project asks none) or were sent back by the review of that submission, the share accepted. An item still
 * waiting for its review is neither, so work nobody has decided yet is no rate ("—") rather than a rate of zero, which
 * would read as everything they did being sent back.
 */
export function acceptRate(row: Pick<Contributor, 'accepted' | 'changes_requested'>): string {
	const decided = row.accepted + row.changes_requested;
	return decided === 0 ? '—' : `${Math.round((row.accepted / decided) * 100)}%`;
}
