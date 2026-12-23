/**
 * What the relationships between two nodes are called and what they say, from what an edge of the graph, or a node's
 * detail, tells of them: their kinds and the things they say, a line each. Pure.
 */

import { counted } from '#lib/dock/panel-footer.ts';

/** How much of a graph is drawn, as a panel's footer says it. */
export const drawnWords = (entities: number, relationships: number): string =>
	`${counted(entities, 'entity', 'entities')} and ${counted(relationships, 'relationship')}`;

/** The longest thing said that is a relationship's name: past it, it is a sentence about the two. */
const NAME_CHARS = 24;
/** The most kinds one name holds. */
const MOST_KINDS = 3;
/** The kinds an extraction gives a relationship it has no word for: as the line itself, they say only that there is one. */
const NO_WORD = /^(relation|relationship|related|related to|relates to)$/;

/** The things `lines` hold, each once: an extraction that met one relationship several times joins what it read of it with
 *  `<SEP>` (LightRAG's). */
const each = (lines: string): string[] => [
	...new Set(
		lines
			.split(/\n|<SEP>/)
			.map((said) => said.trim())
			.filter((said) => said !== ''),
	),
];

/** What relates two nodes is called: their relationships' kinds as words, else what they say where that is one thing of a
 *  name's length, else nothing. */
export function relationName(kinds: string, description: string): string {
	const words = new Set(
		each(kinds)
			.map((kind) => kind.replaceAll('_', ' ').toLocaleLowerCase())
			.filter((kind) => !NO_WORD.test(kind)),
	);
	if (words.size > 0)
		return `${[...words].slice(0, MOST_KINDS).join(', ')}${words.size > MOST_KINDS ? ' and more' : ''}`;
	const [only = '', ...others] = each(description);
	return others.length === 0 && only.length <= NAME_CHARS ? only : '';
}

/** What two nodes' relationships are called, and what they say past that. */
export interface Told {
	relation: string;
	said: readonly string[];
}
export function told(kinds: string, description: string): Told {
	const relation = relationName(kinds, description);
	return { relation, said: each(description).filter((said) => said !== relation) };
}
