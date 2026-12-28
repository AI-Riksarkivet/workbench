/**
 * What the fields a person writes in may hold: the most characters the annotator takes of each, so a field stops there
 * and no form is refused for its length once it is sent. The doors' own numbers are `annotator.projects.models`,
 * `annotator.projects.ontology` and the request models; a view and a query named in this browser take a shared view's.
 */
export const LONGEST = {
	title: 200,
	description: 4000,
	instructions: 20_000,
	shortName: 128,
	className: 128,
	meaning: 1000,
	viewName: 200,
	note: 4000,
	prompt: 2000,
} as const;

/** The characters drawn as nothing, as `annotator.text` has them: spaces, controls, and letters that only fill. */
const UNSEEN = '\\p{Z}\\p{Cc}\\p{Cf}\\u115f\\u1160\\u3164\\uffa0\\u2800';

/** The attributes of a field whose text is shown as a name: spaces alone would show nothing. An empty one is the field's
 *  `required` to refuse. */
export const SHOWN = {
	pattern: `.*[^${UNSEEN}].*`,
	title: 'Write something other than spaces.',
} as const;

/** The attributes of a field that lists classes with commas between them. */
export const CLASS_LIST = {
	pattern: `(?=.*[^,${UNSEEN}])[^,]{0,${LONGEST.className}}(,[^,]{0,${LONGEST.className}})*`,
	title: `At least one class, each of at most ${LONGEST.className} characters.`,
} as const;
