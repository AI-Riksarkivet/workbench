import type { ReadSummary } from '../src/lib/api/read-summary.ts';

/** The tables each door that says what it read is of. */
const ABOUT: Readonly<Record<string, string[]>> = {
	'/api/search': ['chunks'],
	'/api/documents': ['documents'],
};

/** `text` in ASCII, as a header must be: every other character escaped. */
function ascii(text: string): string {
	return [...text]
		.map((c) => {
			const code = c.charCodeAt(0);
			return code < 128 ? c : `\\u${code.toString(16).padStart(4, '0')}`;
		})
		.join('');
}

/**
 * What the stand-in viewer and search say each answer read (`X-Read-Summary`, `workbench.lancekit.read_summary`), as the
 * services do of a search and of a page of documents: the door, the tables at the versions the read named (`at=`), what
 * was asked, the rows, the bytes (none for a search, which nothing counts) and the time. An answer carries the id its
 * request was sent with, as every service's does. A refused answer says nothing.
 */
export function saying(req: Request, res: Response): Response {
	const id = req.headers.get('x-request-id');
	if (id !== null) res.headers.set('x-request-id', id);
	const url = new URL(req.url);
	const about = ABOUT[url.pathname];
	if (!res.ok || about === undefined) return res;
	const dataset = url.searchParams.get('dataset') ?? '';
	const versions = new Map(
		url.searchParams.getAll('at').map((at): [string, string] => {
			const [table = '', version = '1'] = at.split('@');
			return [table, version];
		}),
	);
	const search = url.pathname === '/api/search';
	// A search with a picture has its words in its form.
	const q = url.searchParams.get('q');
	const summary: Partial<ReadSummary> = {
		door: url.pathname,
		tables: about.map((name) => ({
			table: `${dataset}$${name}`,
			version: Number(versions.get(name) ?? 1),
		})),
		asked: search
			? `${q === null ? 'with a picture' : `“${q}” by keyword`}, the best 100`
			: 'rows 1 to 24',
		columns: ['doc_id', 'title'],
		rows: 3,
		...(search ? {} : { bytes: 14_272 }),
		ms: 4,
	};
	res.headers.set('x-read-summary', ascii(JSON.stringify(summary)));
	return res;
}
