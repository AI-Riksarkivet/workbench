import { describe, expect, it } from 'vitest';
import { failureOf, headed } from './failure-words.ts';

describe('what a refused query is headed with', () => {
	it.each([
		['about:blank#table-unreadable', 'A table cannot be read'],
		['about:blank#query-answer-changed', 'The rows are not the same any more'],
	])('of the viewer’s %s: %s', (type, words) => {
		expect(headed(failureOf({ ok: false, status: 409, detail: 'Why.', type }))).toBe(words);
	});
});
