import { describe, expect, it } from 'vitest';
import type { TopicNode } from '@workbench/explorer-api';
import { rankedTree, treeCount, treePath } from './tree-view.ts';

const tree: TopicNode = {
	name: 'All',
	children: [
		{
			name: 'Letters',
			children: [
				{ name: 'Harbour', value: 3 },
				{ name: 'Trade', value: 2 },
			],
		},
		{ name: 'Noise', value: 4 },
	],
};

describe('what a treemap shows', () => {
	it('follows the drill as far as its names resolve', () => {
		expect(treePath(tree, ['Letters', 'Harbour']).map((n) => n.name)).toEqual([
			'All',
			'Letters',
			'Harbour',
		]);
		expect(treePath(tree, ['Gone', 'Harbour']).map((n) => n.name)).toEqual(['All']);
	});

	it('ranks the largest first and topics of one size by their names, however they are stored', () => {
		const stored = { name: 'All', children: [...tree.children!, { name: 'Maps', value: 5 }] };
		for (const children of [stored.children, stored.children.toReversed()])
			expect(rankedTree({ name: 'All', children }).children!.map((c) => c.data.name)).toEqual([
				'Letters',
				'Maps',
				'Noise',
			]);
	});

	it('counts the leaves of the level shown, and what the noise toggle hides', () => {
		expect(treeCount(tree, 'Noise', false)).toEqual({ shown: 5, hidden: 4 });
		expect(treeCount(tree, 'Noise', true)).toEqual({ shown: 9, hidden: 0 });
		expect(treeCount(tree, '', false)).toEqual({ shown: 9, hidden: 0 });
	});
});
