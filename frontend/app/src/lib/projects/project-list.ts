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

/** What the page says where no project is that far. */
export const NONE_IN: Record<Stage, string> = {
	open: 'No project is open now',
	published: 'No project is published yet',
	archived: 'No project is archived',
};

const stageOf = (state: ProjectState): Stage =>
	state === 'published' || state === 'archived' ? state : 'open';

export function stageCounts(projects: readonly Project[]): Record<Stage, number> {
	const out = { open: 0, published: 0, archived: 0 };
	for (const { state } of projects) out[stageOf(state)] += 1;
	return out;
}

/** The address's word for every stage: with no word the page shows the open ones, which are what a reader comes for. */
const EVERY = 'all';

/** The stage `said` (`?stage=`) asks for; null is any. */
export const stageAsked = (said: string | null): Stage | null =>
	said === EVERY ? null : (STAGES.find((stage) => stage === said) ?? 'open');

/** `stage` as the address says it, the open ones with no word. */
export const stageSaid = (stage: Stage | null): string | null =>
	stage === null ? EVERY : stage === 'open' ? null : stage;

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
