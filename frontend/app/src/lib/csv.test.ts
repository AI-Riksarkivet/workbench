import { describe, expect, it } from 'vitest';
import { csvName, csvOf, type CsvField } from './csv.ts';

/** The one record of a file holding `fields` under no header. */
const record = (...fields: CsvField[]): string => csvOf(['h'], [fields]).split('h\r\n')[1]!;

describe('the rows listed, as a CSV file', () => {
	it('starts with a byte order mark and ends each record with CRLF', () => {
		expect(csvOf(['a', 'b'], [['å', { number: '1' }]])).toBe('\u{FEFF}a,b\r\nå,1\r\n');
	});

	it('quotes a comma, a quote and a line break, and tells an empty text from a null', () => {
		expect(record('a, b', 'say "hej"', 'two\nlines', '', null, 'plain')).toBe(
			'"a, b","say ""hej""","two\nlines","",,plain\r\n',
		);
	});

	it('gives a text a spreadsheet would run an apostrophe, and leaves a number its sign', () => {
		expect(record('=1+1', '+46', '-x', '@SUM(A1)', '\tx', '＝1', 'a=b', { number: '-3' })).toBe(
			`"'=1+1","'+46","'-x","'@SUM(A1)","'\tx","'＝1",a=b,-3\r\n`,
		);
	});

	it('is named by what it holds, without what a file system refuses', () => {
		expect(csvName('lake~acme$corpus', 'chunks', 'v3', 'rows 1–50')).toBe(
			'lake-acme-corpus-chunks-v3-rows-1-50.csv',
		);
	});
});
