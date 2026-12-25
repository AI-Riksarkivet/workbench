import { describe, expect, it } from 'vitest';
import { pathCrumbs } from './breadcrumb.ts';

const PAGES = new Map([
	['/datasets', 'Datasets'],
	['/projects', 'Projects'],
]);
const TASK = '/projects/[project]/tasks/[task]';

describe('the breadcrumb of a path', () => {
	it('is its area and the things open in it, without a word of the route that is no page', () => {
		expect(pathCrumbs('/projects/p1/tasks/t%2F1', TASK, PAGES)).toEqual([
			{ id: 'projects', label: 'Projects', href: '/projects', name: false },
			{ id: 'projects/p1', label: 'p1', href: '/projects/p1', name: true },
			{ id: 'projects/p1/tasks/t%2F1', label: 't/1', href: '/projects/p1/tasks/t%2F1', name: true },
		]);
	});

	it('names a thing exactly as its id is written, and still says where a path that is no page stands', () => {
		expect(pathCrumbs('/datasets/acme-wh', '/datasets/[id]', PAGES).map((c) => c.label)).toEqual([
			'Datasets',
			'acme-wh',
		]);
		expect(pathCrumbs('/nowhere/at-all', null, PAGES).map((c) => c.label)).toEqual(['At all']);
	});
});
