/**
 * The rows a panel lists, written as a CSV file in the browser: RFC 4180 (records ended by CRLF, a field holding a
 * comma, a quote or a line break in quotes, a quote doubled), in UTF-8 with a byte order mark, without which Excel reads
 * å, ä and ö in the machine's own code page.
 *
 * A text a spreadsheet would run is written so that it does not (OWASP, "CSV Injection"): one beginning with `=`, `+`,
 * `-`, `@`, a tab, a carriage return or a line feed, in the full-width forms of the first four too, is given an
 * apostrophe before it. A number is no text and is written as its digits, its sign included.
 *
 * Pure but for `download`, so the quoting is held by its unit test.
 */

/** One field: text, a number by its digits, or null for a cell holding nothing. */
export type CsvField = string | { number: string } | null;

const RUNS = /^[=+\-@\t\r\n＝＋－＠]/;
const QUOTED = /[",\r\n]/;

/** A null is an empty field, and an empty text a quoted one, so a reader of the file tells them apart. */
function field(value: CsvField): string {
	if (value === null) return '';
	if (typeof value !== 'string') return value.number;
	const text = RUNS.test(value) ? `'${value}` : value;
	return text === '' || text !== value || QUOTED.test(text)
		? `"${text.replaceAll('"', '""')}"`
		: text;
}

/** `rows` under `header`, as the file's text. */
export function csvOf(header: readonly string[], rows: Iterable<readonly CsvField[]>): string {
	const records = [header, ...rows].map((record) => `${record.map(field).join(',')}\r\n`);
	return `\u{FEFF}${records.join('')}`;
}

/** `parts` as a file's name: what a file system may refuse becomes a hyphen. */
export function csvName(...parts: readonly (string | number)[]): string {
	const name = parts.join('-').replace(/[^\p{L}\p{N}._-]+/gu, '-');
	return `${name.replace(/^-+|-+$/g, '')}.csv`;
}

/** Hand `text` to the reader as the file `name`, from `doc`: the page's document, or its popout window's, whose click
 *  the download is. */
export function download(doc: Document, name: string, text: string): void {
	const view = doc.defaultView;
	if (view === null) return;
	const url = view.URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
	const link = doc.createElement('a');
	link.href = url;
	link.download = name;
	doc.body.append(link);
	link.click();
	link.remove();
	// The browser has read the URL by the time it answers the click's task.
	view.setTimeout(() => view.URL.revokeObjectURL(url), 0);
}
