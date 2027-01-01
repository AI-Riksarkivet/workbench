import { describe, expect, it } from 'vitest';
import type { Project, ProjectState } from '#lib/api/projects.types.ts';
import { projectsShown, stageAsked, stageCounts, stageSaid } from './project-list.ts';

const project = (title: string, state: ProjectState, description = ''): Project =>
	({ project_id: title, slug: title.toLowerCase(), title, description, state }) as Project;

const PROJECTS = [
	project('Seals', 'archived'),
	project('Letters', 'labeling', 'Which pages are letters.'),
	project('Minutes', 'publish_failed'),
	project('Films', 'published'),
	project('Charters', 'draft'),
];
const titles = (q: string, stage: 'open' | 'published' | 'archived' | null) =>
	projectsShown(PROJECTS, { q, stage }).map((p) => p.title);

describe('the projects shown', () => {
	it('puts the ones still worked on first, then the published, then the archived, each in the order listed', () => {
		expect(titles('', null)).toEqual(['Letters', 'Minutes', 'Charters', 'Films', 'Seals']);
	});

	it('keeps one stage, and finds every word asked in the title, the slug or the description', () => {
		expect(titles('', 'open')).toEqual(['Letters', 'Minutes', 'Charters']);
		expect(titles('pages LETTERS', null)).toEqual(['Letters']);
		expect(titles('letters', 'archived')).toEqual([]);
		expect(stageCounts(PROJECTS)).toEqual({ open: 3, published: 1, archived: 1 });
	});

	it('opens on the open ones, and says any other stage in the address', () => {
		expect([null, 'all', 'archived', 'sunk'].map(stageAsked)).toEqual([
			'open',
			null,
			'archived',
			'open',
		]);
		expect((['open', null, 'archived'] as const).map(stageSaid)).toEqual([null, 'all', 'archived']);
	});
});
