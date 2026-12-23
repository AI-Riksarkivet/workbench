/**
 * What the relationships between two nodes are called and what they say, from what an edge of the graph, or a node's
 * detail, tells of them: their kinds and the things they say, a line each. Pure.
 */

import { counted, type Cut } from '#lib/dock/panel-footer.ts';

/** How much of a graph is drawn, as a panel's footer says it. */
export const drawnWords = (entities: number, relationships: number): string =>
	`${counted(entities, 'entity', 'entities')} and ${counted(relationships, 'relationship')}`;

/** The neighbours the nodes expanded have past those added, as a panel's footer says them. */
export function unshownCut(unshown: readonly { name: string; more: number }[]): Cut | null {
	if (unshown.length === 0) return null;
	const each = unshown.map(
		({ name, more }) =>
			`${more.toLocaleString()} more ${more === 1 ? 'relates' : 'relate'} to ${name}`,
	);
	return {
		text: `${counted(
			unshown.reduce((sum, { more }) => sum + more, 0),
			'neighbour',
		)} not shown`,
		detail: `Expanding a node adds the most related to it: ${each.join(', ')}.`,
	};
}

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

/** The kinds of relationship `kinds` holds, as words, each once. */
const kindsOf = (kinds: string): string[] => [
	...new Set(
		each(kinds)
			.map((kind) => kind.replaceAll('_', ' ').toLocaleLowerCase())
			.filter((kind) => !NO_WORD.test(kind)),
	),
];

/** What relates two nodes is called: their relationships' kinds as words, else what they say where that is one thing of a
 *  name's length, else nothing. */
export function relationName(kinds: string, description: string): string {
	const words = kindsOf(kinds);
	if (words.length > 0)
		return `${words.slice(0, MOST_KINDS).join(', ')}${words.length > MOST_KINDS ? ' and more' : ''}`;
	const [only = '', ...others] = each(description);
	return others.length === 0 && only.length <= NAME_CHARS ? only : '';
}

const wordsOf = (text: string): string[] => text.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** The words that tell neither what relates two things nor which way: "by", "of", "to" and "has" may turn it round. */
const PLAIN = new Set('a an the is are was were be been'.split(' '));
const telling = (words: readonly string[]): string =>
	words.filter((word) => !PLAIN.has(word)).join(' ');

/** The names a relationship runs from and to. */
interface Ends {
	from: string;
	to: string;
}

/** Whether `said` only puts one of the relationship's `kinds` between its two ends, the way it runs. */
function repeats(said: string, kinds: readonly string[], ends: Ends): boolean {
	const [words, from, to] = [wordsOf(said), wordsOf(ends.from), wordsOf(ends.to)];
	const between = words.slice(from.length, words.length - to.length);
	return (
		[...from, ...between, ...to].join(' ') === words.join(' ') &&
		kinds.some((kind) => telling(wordsOf(kind)) === telling(between))
	);
}

/** What two nodes' relationships are called, and what they say past that and the two names. */
export interface Told {
	relation: string;
	said: readonly string[];
}
export function told(kinds: string, description: string, ends?: Ends): Told {
	const relation = relationName(kinds, description);
	const named = kindsOf(kinds).slice(0, MOST_KINDS);
	const said = each(description).filter(
		(line) => line !== relation && !(ends && repeats(line, named, ends)),
	);
	return { relation, said };
}
