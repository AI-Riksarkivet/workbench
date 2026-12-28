import { describe, expect, it } from 'vitest';
import { counted } from '#lib/words.ts';
import {
	bothCuts,
	extentCut,
	notesCut,
	range,
	rangeOfMore,
	readTime,
	selectionListed,
	sendLabel,
	sendShort,
	slowTime,
} from './panel-footer.ts';

describe("a panel footer's count", () => {
	it.each([
		[0, 'row', undefined, '0 rows'],
		[1, 'row', undefined, '1 row'],
		[12430, 'row', undefined, '12,430 rows'],
		[2, 'match', 'matches', '2 matches'],
	])('%d of %s reads %j', (n, one, other, text) => {
		expect(counted(n, one, other)).toBe(text);
	});

	it.each([
		[1, 50, 12430, '1–50 of 12,430 rows'],
		[51, 51, 51, '51–51 of 51 rows'],
		[0, 0, 0, '0 rows'],
	])('rows %d to %d of %d read %j', (first, last, total, text) => {
		expect(range(first, last, total, 'rows')).toBe(text);
	});

	it('says that more follow a page no one counted past', () => {
		expect(rangeOfMore(1_001, 1_050, 'matching rows')).toBe(
			'1,001–1,050 shown, more matching rows follow',
		);
	});
});

describe("a panel footer's time", () => {
	it.each([
		[0.4, '<1 ms'],
		[42.4, '42 ms'],
		[999.4, '999 ms'],
		[1234, '1.2 s'],
		[12_345, '12 s'],
	])('%d ms reads %j', (ms, text) => {
		expect(readTime(ms)).toBe(text);
	});

	it('is said only of a read that kept someone waiting', () => {
		expect([null, 999, 1_000].map(slowTime)).toEqual([null, null, '1.0 s']);
	});
});

describe('what a derived read left out, as a footer says it', () => {
	it('says nothing of a read of the whole table', () => {
		expect(extentCut({ total: 10, read: 10, sampled: false, cut: null })).toBeNull();
	});

	it('names a sample by how many rows it was drawn from', () => {
		expect(extentCut({ total: 3_000_000, read: 1_000_000, sampled: true, cut: null })).toEqual({
			text: 'Sample of 1,000,000 of 3,000,000 rows',
			detail: 'Built from an evenly spaced sample of 1,000,000 of the table’s 3,000,000 rows.',
		});
	});

	it('names the bound that stopped a read, and how far it read', () => {
		expect(
			extentCut({
				total: 3_000_000,
				read: 182_000,
				sampled: true,
				cut: 'the read stopped at 96 MiB of values',
			}),
		).toEqual({
			text: '182,000 of 3,000,000 rows read: the read stopped at 96 MiB of values',
			detail:
				'Built from 182,000 of the table’s 3,000,000 rows: the read stopped at 96 MiB of values.',
		});
	});

	it('joins several notes into one line, each whole in its detail', () => {
		expect(notesCut([])).toBeNull();
		expect(notesCut(['2 rows left out', '1 long id cut'])).toEqual({
			text: '2 rows left out · 1 long id cut',
			detail: '2 rows left out. 1 long id cut.',
		});
	});
});

describe("the send action's words", () => {
	it.each([
		[0, 'Send to a project'],
		[1, 'Send 1 item to a project'],
		[1200, 'Send 1,200 items to a project'],
	])('%d items reads %j', (n, text) => {
		expect(sendLabel(n)).toBe(text);
	});

	it.each([
		[0, 'Send'],
		[20, 'Send 20 items'],
	])('%d items reads %j where the footer is narrow', (n, text) => {
		expect(sendShort(n)).toBe(text);
	});
});

describe('what a selection lists of itself', () => {
	it('says nothing when all of it is listed, and how much when it is not', () => {
		expect(selectionListed(1000, 20, 1000)).toBeNull();
		expect(selectionListed(1000, 1200, 1000)?.text).toBe(
			'The first 1,000 of 1,200 selected are listed',
		);
	});

	it('says a selection past what one send takes must be narrowed to it to be sent', () => {
		expect(selectionListed(1000, 1200, 1000)?.detail).toBe(
			'The selection holds 1,200 points; its first 1,000 rows are read and listed. One send takes at most 1,000 items, so narrow the selection to 1,000 to send it.',
		);
	});

	it('names two things left out in one line, and each in the detail', () => {
		const sample = { text: 'Drawn from a sample', detail: 'A sample is drawn.' };
		const listed = { text: 'The first 1,000 listed', detail: 'Its first rows are listed.' };
		expect(bothCuts(sample, null)).toBe(sample);
		expect(bothCuts(sample, listed)).toEqual({
			text: 'Drawn from a sample · The first 1,000 listed',
			detail: 'A sample is drawn. Its first rows are listed.',
		});
	});
});
