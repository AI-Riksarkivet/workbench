import { describe, expect, it } from 'vitest';
import { query } from '#lib/reads.svelte.ts';
import { forgetOtherVersions, reading, versionsOf, withVersions } from './reading.ts';

const facts = {
	tables: {
		documents: { version: 3, committed_at: '2026-12-21T09:03:00Z' },
		chunks: { version: 7, committed_at: '2026-12-21T09:07:00.000001Z' },
	},
};

describe('the versions a dataset page names on its reads', () => {
	it('names every table of the facts, sorted, as one `at=` each, keeping the path as it was', () => {
		expect(versionsOf(facts as never)).toEqual([
			'chunks@7@2026-12-21T09:07:00.000001Z',
			'documents@3@2026-12-21T09:03:00Z',
		]);
		expect(
			withVersions('/api/documents?dataset=lake~a%24b&page=1', ['chunks@7', 'documents@3']),
		).toBe('/api/documents?dataset=lake~a%24b&page=1&at=chunks%407&at=documents%403');
		expect(withVersions('/api/signed-media', ['t@1@2026-12-21T09:00:00Z'])).toBe(
			'/api/signed-media?at=t%401%402026-12-21T09%3A00%3A00Z',
		);
	});

	it('names them on the shown dataset’s reads alone, and on none once its page is gone', () => {
		const first = reading.set('lake~a$b', ['chunks@7', 'documents@3']);
		const at = (path: string) => new URL(reading.named(path), 'http://x').searchParams.getAll('at');
		expect(at('/api/documents?dataset=lake~a%24b')).toEqual(['chunks@7', 'documents@3']);
		expect(at('/api/datasets/lake~a%24b/documents/peaks?key=d1')).toEqual([
			'chunks@7',
			'documents@3',
		]);
		expect(at('/api/datasets/lake~a%24b/descriptor/suggestion')).toEqual([
			'chunks@7',
			'documents@3',
		]);
		// Another dataset's read, the facts and the versions check are no reads at the page's versions.
		expect(at('/api/documents?dataset=lake~a%24c')).toEqual([]);
		expect(at('/api/datasets/lake~a%24b')).toEqual([]);
		expect(at('/api/datasets/lake~a%24b/versions')).toEqual([]);
		// A read naming versions of its own keeps them.
		expect(at('/api/documents?dataset=lake~a%24b&at=documents%402')).toEqual(['documents@2']);

		// A page mounted again on newer versions before the old one let go keeps naming its own.
		const newer = reading.set('lake~a$b', ['chunks@7', 'documents@4']);
		reading.leave(first);
		expect(at('/api/documents?dataset=lake~a%24b')).toEqual(['chunks@7', 'documents@4']);
		// And so does one mounted again on the SAME versions (a description saved on the page): the old page's leave is
		// its own, never the new one's.
		const again = reading.set('lake~a$b', ['chunks@7', 'documents@4']);
		reading.leave(newer);
		expect(at('/api/documents?dataset=lake~a%24b')).toEqual(['chunks@7', 'documents@4']);
		reading.leave(again);
		expect(at('/api/documents?dataset=lake~a%24b')).toEqual([]);
		expect(reading.versions('lake~a$b')).toEqual([]);
		// What is held of the dataset is keyed as its reads name it: at its latest, once no page shows it.
		expect(reading.at('lake~a$b')).toBe('');
	});
});

describe('what is held of a dataset at versions its page read it at', () => {
	it('is let go when the page moves the dataset to other versions, and nothing else is', async () => {
		const read = query(
			'unchecked',
			async ({ dataset, at }: { dataset: string; at: string }) => `${dataset}@${at}`,
		);
		forgetOtherVersions(read, (input) => input);
		reading.set('lake~x$y', ['chunks@1']);
		const old = read({ dataset: 'lake~x$y', at: reading.at('lake~x$y') });
		const latest = read({ dataset: 'lake~x$y', at: '' });
		const other = read({ dataset: 'lake~x$z', at: 'chunks@1' });
		await Promise.all([old, latest, other]);

		const moved = reading.set('lake~x$y', ['chunks@2']);

		expect(read({ dataset: 'lake~x$y', at: 'chunks@1' })).not.toBe(old);
		expect(read({ dataset: 'lake~x$y', at: '' })).toBe(latest);
		expect(read({ dataset: 'lake~x$z', at: 'chunks@1' })).toBe(other);
		reading.leave(moved);
	});
});
