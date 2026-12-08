import type { Me } from '#lib/api/me.api.ts';
import { linkWith } from '#lib/project.ts';

/**
 * Where the app's root opens for this person, read from `GET /me` alone. A person whose only work is labeling (they
 * administer no organisation, and annotator is their working role on every project they hold one on) opens on their
 * tasks: the one project's queue, or their projects when they label in several. Anyone else, and a reader `/me` could
 * not be read for, opens on the datasets. Navigation only: every door checks the person's role itself.
 *
 * `project` is the project the address named (`?project=`), kept on the datasets and the project list.
 */
export function landingOf(me: Me | null, project: string | null): string {
	const labelsOnly =
		me !== null &&
		!me.estate_admin &&
		me.projects.length > 0 &&
		me.projects.every((p) => p.role === 'annotator');
	if (!labelsOnly) return linkWith(project)('/datasets');
	const [only, ...others] = me.projects;
	if (only !== undefined && others.length === 0)
		return linkWith(only.project)(`/projects/${encodeURIComponent(only.project)}`);
	return linkWith(project)('/projects');
}
