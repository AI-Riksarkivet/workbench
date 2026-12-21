/**
 * What a topic treemap shows, as data: the path its drill names below the root, and how much the level shown counts,
 * with what the noise toggle hides. Read by the treemap that draws it and by the panel whose toolbar and footer say
 * it, so both read one answer.
 */
import type { TopicNode } from '@workbench/explorer-api';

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
