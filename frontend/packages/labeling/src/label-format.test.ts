import { describe, expect, it } from 'vitest';
import { LABEL_FORMAT, labelFormatRefusal } from './label-format';

describe('labelFormatRefusal', () => {
	const [key, version] = Object.entries(LABEL_FORMAT)[0] ?? ['', ''];

	it.each<[string, ReadonlyMap<string, string> | number, string | null]>([
		['its own version', new Map([[key, version]]), null],
		['no version', new Map<string, string>(), `names no label format version (${key})`],
		[
			'another version',
			new Map([[key, '999']]),
			`is label format 999, and this page reads label format ${version}: reload the page`,
		],
		['its own version, as a draft does', Number(version), null],
		[
			'another version, as a draft does',
			999,
			`is label format 999, and this page reads label format ${version}: reload the page`,
		],
	])('reads a table or draft naming %s as said', (_named, metadata, refusal) => {
		expect(labelFormatRefusal(metadata)).toBe(refusal);
	});
});
