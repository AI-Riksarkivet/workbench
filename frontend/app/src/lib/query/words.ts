/**
 * What stands in a statement, in either language a dataset is asked in, read as the viewer reads it
 * (`viewer.services.query_text`): its strings and comments told from its words, so that the editor colours them, the panel
 * finds the `$names` it waits for values of, and the names offered at the caret fit where it stands. The engine parses the
 * statement; nothing here decides what it means. Pure.
 */

import type { Language } from '#lib/api/query.api.ts';

export const LANGUAGES: Readonly<Record<Language, string>> = { sql: 'SQL', cypher: 'Cypher' };

/** A word, a quoted name, a `$name`, a string, a comment, or a single other character: what it says (a quoted name
 *  without its quotes, a `$name` without its `$`), where it stands, and whether it follows a dot. */
export interface Word {
	kind: 'comment' | 'string' | 'name' | 'parameter' | 'word' | 'mark';
	text: string;
	start: number;
	end: number;
	member: boolean;
}

const LETTER = String.raw`[\p{Alphabetic}\p{N}_]`;
/** Each language's lexemes. A letter is what the engine takes for one (lance-csr 0.20.0): a vowel sign is, and an accent
 *  that stands apart from its letter is not. A string of Cypher takes either quote and no escape in it; one of SQL doubles
 *  its quote, or stands between dollars. One left open runs to the text's end. */
const LEXEMES: Readonly<Record<Language, RegExp>> = {
	sql: new RegExp(
		[
			String.raw`(?<comment>--[^\n]*|/\*)`,
			String.raw`(?<string>'(?:[^']|'')*(?:'|$)|\$(?<tag>${LETTER}*)\$.*?(?:\$\k<tag>\$|$))`,
			'(?<name>"(?:[^"]|"")*(?:"|$)|`(?:[^`]|``)*(?:`|$))',
			String.raw`\$(?<parameter>${LETTER}+)`,
			String.raw`(?<word>${LETTER}(?:${LETTER}|\$)*)`,
			String.raw`(?<mark>\S)`,
		].join('|'),
		'gsu',
	),
	cypher: new RegExp(
		[
			String.raw`(?<comment>//[^\n]*|/\*.*?(?:\*/|$))`,
			`(?<string>'[^']*(?:'|$)|"[^"]*(?:"|$))`,
			'(?<name>`(?:[^`]|``)*(?:`|$))',
			String.raw`\$(?<parameter>${LETTER}+)`,
			String.raw`(?<word>${LETTER}+)`,
			String.raw`(?<mark>\S)`,
		].join('|'),
		'gsu',
	),
};
const KINDS = ['comment', 'string', 'name', 'parameter', 'word', 'mark'] as const;

/** Where the block comment of SQL opened at `start` ends, those nested in it closed first. */
function afterComment(text: string, start: number): number {
	let depth = 0;
	for (const { 0: edge, index } of text.slice(start).matchAll(/\/\*|\*\//g)) {
		depth += edge === '/*' ? 1 : -1;
		if (depth === 0) return start + index + edge.length;
	}
	return text.length;
}

/** A name out of the quotes it stands in, whose last is missing while it is being written. */
function unquoted(name: string): string {
	const quote = name[0]!;
	const closed = name.length > 1 && name.endsWith(quote);
	return name.slice(1, closed ? -1 : undefined).replaceAll(quote + quote, quote);
}

/** Everything `text` says, in order. */
export function wordsOf(text: string, language: Language): Word[] {
	const lexemes = new RegExp(LEXEMES[language]);
	const words: Word[] = [];
	for (let found = lexemes.exec(text); found !== null; found = lexemes.exec(text)) {
		const groups = found.groups ?? {};
		const kind = KINDS.find((each) => groups[each] !== undefined) ?? 'mark';
		const start = found.index;
		if (language === 'sql' && found[0] === '/*') lexemes.lastIndex = afterComment(text, start);
		const end = lexemes.lastIndex;
		const said = kind === 'comment' ? text.slice(start, end) : groups[kind]!;
		words.push({
			kind,
			text: kind === 'name' ? unquoted(said) : said,
			start,
			end,
			member: words.at(-1)?.kind === 'mark' && words.at(-1)?.text === '.',
		});
	}
	return words;
}

/** Whether `word` is the language's own `keyword`, and no name spelled alike. */
export const isKeyword = (word: Word | undefined, keyword: string): boolean =>
	word?.kind === 'word' && !word.member && word.text.toUpperCase() === keyword;
