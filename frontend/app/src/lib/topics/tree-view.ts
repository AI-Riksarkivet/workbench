/**
 * What a topic treemap shows, as data: the path its drill names below the root, and how much the level shown counts,
 * with what the noise toggle hides. Read by the treemap that draws it and by the panel whose toolbar and footer say
 * it, so both read one answer.
 */
import type { TopicNode } from '@workbench/explorer-api';
import { hierarchy, type HierarchyNode } from 'd3-hierarchy';

/** The nodes from the root down the drill's names, as far as they resolve. */
export function treePath(hierarchy: TopicNode, drill: readonly string[]): TopicNode[] {
	const nodes: TopicNode[] = [hierarchy];
	for (const name of drill) {
		const next = nodes.at(-1)?.children?.find((c) => c.name === name);
		if (!next) break;
		nodes.push(next);
	}
	return nodes;
}

/** `node` without its noise bucket, at every depth. */
export function pruneNoise(node: TopicNode, noiseLabel: string): TopicNode {
	if (!node.children) return node;
	return {
		...node,
		children: node.children
			.filter((c) => c.name !== noiseLabel)
			.map((c) => pruneNoise(c, noiseLabel)),
	};
}

/** What the leaves under `node` count: a branch contributes nothing of its own. */
function leafSum(node: TopicNode): number {
	if (!node.children?.length) return node.value ?? 0;
	return node.children.reduce((sum, child) => sum + leafSum(child), 0);
}

/** `node` as every drawing of it lays it out: each topic counting its leaves, the largest first and those of one size by
 *  their names, the atlas's own order, so a topic has one rank, and so one hue, in each. */
export function rankedTree(node: TopicNode): HierarchyNode<TopicNode> {
	return hierarchy<TopicNode>(node)
		.sum((d) => (d.children?.length ? 0 : (d.value ?? 0)))
		.sort(
			(a, b) =>
				(b.value ?? 0) - (a.value ?? 0) ||
				Number(a.data.name > b.data.name) - Number(a.data.name < b.data.name),
		);
}

/** How much the level `node` shows counts, and how much of it the noise toggle hides (0 with noise shown). */
export function treeCount(
	node: TopicNode,
	noiseLabel: string,
	showNoise: boolean,
): { shown: number; hidden: number } {
	const all = leafSum(node);
	if (showNoise || noiseLabel === '') return { shown: all, hidden: 0 };
	const shown = leafSum(pruneNoise(node, noiseLabel));
	return { shown, hidden: all - shown };
}
