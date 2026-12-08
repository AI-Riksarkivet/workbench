/**
 * A project's automatic acceptance of a model's confident proposals (ADR 0031), as the pages word and send it. Pure:
 * the settings form, the model counts and the item lists call these.
 */
import type { AutoAccept } from '#lib/api/projects.types.ts';

/** The setting as the settings door takes it: whole. */
export interface AutoAcceptSetting {
	enabled: boolean;
	threshold: number;
	sample_rate: number;
}

/** The setting the form holds, when it differs from the stored one; null when nothing changed. A fraction outside 0
 *  to 1 is sent as it is, for the door to refuse in its own words. */
export function autoAcceptChange(
	stored: AutoAccept,
	form: AutoAcceptSetting,
): AutoAcceptSetting | null {
	const same =
		form.enabled === stored.enabled &&
		form.threshold === stored.threshold &&
		form.sample_rate === stored.sample_rate;
	return same ? null : { ...form };
}

/** A share as a person reads it: "1 %", "12.5 %"; "—" for none yet. */
export function percent(share: number | null): string {
	if (share === null) return '—';
	const value = Math.round(share * 1000) / 10;
	return `${value} %`;
}

/** What an item's automatic acceptance says in a list of items: a check a person still owes it, a check that upheld
 *  or overturned the model, an acceptance no person looked at; null for an item a person decided. */
export function autoMark(
	acceptance:
		| { checked: boolean; check: { overturned: boolean } | null; closed_at?: string | null }
		| null
		| undefined,
): string | null {
	if (!acceptance || acceptance.closed_at) return null;
	if (!acceptance.checked) return 'accepted by model';
	if (acceptance.check === null) return 'check of an automatic acceptance';
	return acceptance.check.overturned
		? 'automatic acceptance overturned'
		: 'automatic acceptance upheld';
}

/** Who a review of an item may not be by, as the annotator's door rules it: whoever submitted it, or, for an item the
 *  project's automatic acceptance took, whoever's save brought the model's proposals. Nobody checks their own work. */
export function standsBehind(task: {
	submitted_by?: string | null;
	auto_acceptance?: { asked_by: string; closed_at?: string | null } | null;
}): string | null {
	const acceptance = task.auto_acceptance;
	return task.submitted_by ?? (acceptance && !acceptance.closed_at ? acceptance.asked_by : null);
}
