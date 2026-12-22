/** The projects page's list: how far each project is, and which of them the page is asked to show. Pure. */
import type { Project, ProjectState } from '#lib/api/projects.types.ts';

/** How far a project is: still worked on (a publish that failed is), published, or put away. */
export const STAGES = ['open', 'published', 'archived'] as const;
export type Stage = (typeof STAGES)[number];

export const STAGE_NAMES: Record<Stage, string> = {
	open: 'Open',
	published: 'Published',
	archived: 'Archived',
};

const stageOf = (state: ProjectState): Stage =>
	state === 'published' || state === 'archived' ? state : 'open';

export function stageCounts(projects: readonly Project[]): Record<Stage, number> {
	const out = { open: 0, published: 0, archived: 0 };
	for (const { state } of projects) out[stageOf(state)] += 1;
	return out;
}

/** What the page is asked to show; a null stage is any. */
export interface ProjectQuery {
	q: string;
	stage: Stage | null;
}

/** The projects the query keeps, those still worked on first and the archived last, otherwise in the order listed. */
export function projectsShown(projects: readonly Project[], { q, stage }: ProjectQuery): Project[] {
	const words = q.toLowerCase().split(/\s+/).filter(Boolean);
	const rank = (p: Project): number => STAGES.indexOf(stageOf(p.state));
	return projects
		.filter((p) => {
			if (stage !== null && stageOf(p.state) !== stage) return false;
			const said = `${p.title} ${p.slug} ${p.description ?? ''}`.toLowerCase();
			return words.every((word) => said.includes(word));
		})
		.sort((a, b) => rank(a) - rank(b));
}
