/** Which picture a point of a dataset's map is drawn with. */
import { describe, expect, it } from 'vitest';
import { pointItem, readPlacement, thumbSource, type ThumbView } from './pictures.ts';

const chunks = (over: Partial<ThumbView> = {}): ThumbView => ({
	keyFields: ['doc_id', 'speech_id', 'chunk_id'],
	docKeyField: 'doc_id',
	hasThumbnail: true,
	frameTileRole: 'frame',
	hasCapability: (name) => name === 'frames',
	whyWithout: () => null,
	...over,
});

it('a link or a view says where pictures are drawn, anything it does not know being the grid', () => {
	expect(readPlacement('points')).toBe('points');
	for (const other of [null, '', 'grid', 'Points', 'scatter'])
		expect(readPlacement(other)).toBe('grid');
});

describe('the picture a point is drawn with', () => {
	it('is a chunk’s own frame, never its document’s thumbnail repeated, and a document’s thumbnail only for a document', () => {
		expect(thumbSource(chunks())).toEqual({ role: 'frame' });
		expect(thumbSource(chunks({ frameTileRole: 'frame_thumbnail' }))).toEqual({
			role: 'frame_thumbnail',
		});
		expect(thumbSource(chunks({ hasCapability: () => false }))).toMatchObject({
			role: null,
			reason: expect.stringMatching(/no frames.*one picture for every chunk/),
		});
		expect(thumbSource(chunks({ keyFields: ['doc_id'] }))).toEqual({ role: 'thumbnail' });
		expect(thumbSource(chunks({ keyFields: ['doc_id'], hasThumbnail: false }))).toMatchObject({
			role: null,
			reason: expect.stringMatching(/no thumbnails/),
		});
	});

	it('is none, with why, where the description names its pictures and the tables do not hold them', () => {
		const lost: Record<string, string> = {
			frames: 'the frames are read from shots, which is not in this dataset',
			'document.thumbnail': 'the thumbnail, the column small, holds text, not pictures',
		};
		const view = { hasThumbnail: false, hasCapability: () => false };
		const whyWithout = (role: string) => lost[role] ?? null;
		expect(thumbSource(chunks({ ...view, whyWithout }))).toEqual({
			role: null,
			reason: 'The frames are read from shots, which is not in this dataset.',
		});
		expect(thumbSource(chunks({ ...view, whyWithout, keyFields: ['doc_id'] }))).toEqual({
			role: null,
			reason: 'The thumbnail, the column small, holds text, not pictures.',
		});
	});

	it('is named from the point’s key, a number or a text, and by no frame where a part of the key is missing', () => {
		const view = chunks();
		expect(pointItem({ role: 'frame' }, ['film-b', 'reel a', 7], view)).toEqual({
			role: 'frame',
			doc_id: 'film-b',
			keys: ['reel a', '7'],
			frame_idx: 0,
		});
		expect(pointItem({ role: 'frame_thumbnail' }, ['film-b', 'reel a', 7], view)).toMatchObject({
			role: 'frame_thumbnail',
			keys: ['reel a', '7'],
		});
		expect(pointItem({ role: 'frame' }, ['film-a', '', 3], view)).toBeNull();
		expect(pointItem({ role: 'thumbnail' }, ['film-a', '', 3], view)).toEqual({
			role: 'thumbnail',
			doc_id: 'film-a',
		});
	});
});
