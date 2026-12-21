/**
 * What the header's view picker says about the view on screen (`ViewPicker.svelte`): its accessible name, the name and
 * tag it shows, whether the arrangement has moved on from it, and why Save changes cannot write into it now.
 */

/** The views' state the picker reads. */
export interface PickerInput {
	/** The person's saved views could not be read. */
	unreadable: boolean;
	/** The view kept in this browser applied now, and whether the arrangement has moved on from it. */
	kept: { name: string; dirty: boolean } | null;
	/** The name of the person's own shared view applied now. */
	shared: string | null;
	/** The name of the shared view this page's link opened, while no other view has been applied or made. */
	linked: string | null;
}

export interface PickerState {
	/** The trigger's accessible name: `View: <name>` with what is true of it. */
	label: string;
	/** The view's name the trigger shows, or null when none is applied. */
	shown: string | null;
	/** What the view is besides its name: the person's own shared copy, or one opened from its link. */
	tag: 'shared' | 'from a link' | null;
	/** The arrangement has unsaved changes against the view applied. */
	unsaved: boolean;
	/** Why Save changes cannot write into the view applied now, or null when it can. */
	refusal: string | null;
}

export function pickerState({ unreadable, kept, shared, linked }: PickerInput): PickerState {
	if (unreadable) {
		return {
			label: 'View: your saved views could not be read',
			shown: null,
			tag: null,
			unsaved: false,
			refusal: 'Your saved views could not be read.',
		};
	}
	if (kept !== null) {
		return {
			label: `View: ${kept.name}${kept.dirty ? ' (unsaved changes)' : ''}`,
			shown: kept.name,
			tag: null,
			unsaved: kept.dirty,
			refusal: kept.dirty ? null : 'No changes to save.',
		};
	}
	const other = shared ?? linked;
	if (other !== null) {
		const tag = shared !== null ? 'shared' : 'from a link';
		return {
			label: `View: ${other} (${tag})`,
			shown: other,
			tag,
			unsaved: false,
			refusal: "A shared view can't be changed. Save it as a new view.",
		};
	}
	return {
		label: 'View: no view',
		shown: null,
		tag: null,
		unsaved: false,
		refusal: 'Apply or make a view first.',
	};
}
