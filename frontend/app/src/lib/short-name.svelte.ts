/**
 * What a new project is called: its title, and the short name its published table and its exports are called by, which
 * holds only what a table's name may (the annotator's `CreateProjectRequest.slug` refuses any other).
 */

/** What the short name's field accepts, as an HTML pattern, and the same in words. */
export const SHORT_NAME = '[a-z0-9]+(-[a-z0-9]+)*';
export const SHORT_NAME_RULE =
	'Lowercase letters a to z and digits, with a hyphen between the words.';

/** The longest one made from a title: the published table's name adds a dozen characters to it. */
const LONGEST = 48;

/** Letters no mark can be taken from, as they are written without them. */
const PLAIN: Readonly<Record<string, string>> = {
	æ: 'ae',
	œ: 'oe',
	ø: 'o',
	ß: 'ss',
	þ: 'th',
	ð: 'd',
	đ: 'd',
	ł: 'l',
	ı: 'i',
};

/** The short name `title` gives, its letters without their marks and no word cut where a whole one fits; empty where the
 *  title holds no letter a table's name may. */
export function shortNameOf(title: string): string {
	const words = title
		.normalize('NFKD')
		.replace(/\p{M}/gu, '')
		.toLowerCase()
		.replace(/[æœøßþðđłı]/g, (letter) => PLAIN[letter]!)
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-|-$/g, '');
	if (words.length <= LONGEST) return words;
	const whole = words.slice(0, LONGEST + 1).lastIndexOf('-');
	return words.slice(0, whole > 0 ? whole : LONGEST);
}

/** A new project's title and short name as a form holds them: the short name is the title's until the person writes one
 *  of their own, and again once they leave its field empty. */
export class ProjectNaming {
	title = $state('');
	#own = $state<string | null>(null);
	readonly short = $derived(this.#own ?? shortNameOf(this.title));

	write(short: string): void {
		this.#own = short;
	}

	left(): void {
		if (this.#own === '') this.#own = null;
	}

	clear(): void {
		this.title = '';
		this.#own = null;
	}
}
