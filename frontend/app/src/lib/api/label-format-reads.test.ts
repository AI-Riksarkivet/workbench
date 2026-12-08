import { afterEach, describe, expect, it, vi } from 'vitest';
import { Table, Utf8, tableToIPC, vectorFromArray } from 'apache-arrow';
import { LABEL_FORMAT } from '@workbench/labeling/label-format';
import { moveLayer, readLayer } from './annotations.api.ts';
import { fetchDraft } from './projects.api.ts';
import { setServices } from './services.ts';

// The app's readers of the label format: the canvas's read of a task's work moved by the rows changed since a revision
// (`?since=`), read at the label format it names and never merged into a layer of another, and a task's draft (the
// compare panel's read), refused in the same words when it names another.

setServices({ annotator: '/api/annotator', viewer: '/api/viewer', search: '/api/search' });

const URL_OF_WORK =
	'https://workbench.example/api/annotations/doc/0/1?project=p1&task=t1&dataset=scans~';
const [KEY = '', VERSION = ''] = Object.keys(LABEL_FORMAT).flatMap((key) => [
	key,
	LABEL_FORMAT[key],
]);

function work(ids: string[], metadata: Record<string, string>): Uint8Array {
	const table = new Table({ id: vectorFromArray(ids, new Utf8()) });
	for (const [key, value] of Object.entries(metadata)) table.schema.metadata.set(key, value);
	return tableToIPC(table, 'stream');
}

function answering(...bodies: { bytes: Uint8Array; revision: number }[]): void {
	const queue = [...bodies];
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => {
			const next = queue.shift();
			if (!next) throw new Error('no answer left');
			return new Response(new Blob([new Uint8Array(next.bytes)]), {
				headers: {
					'content-type': 'application/vnd.apache.arrow.stream',
					'x-annotations-version': String(next.revision),
				},
			});
		}),
	);
}

afterEach(() => vi.unstubAllGlobals());

describe('moveLayer', () => {
	it('refuses the rows changed since a revision when they name another label format than the page reads', async () => {
		answering(
			{ bytes: work(['a'], { [KEY]: VERSION }), revision: 1 },
			{ bytes: work(['b'], { [KEY]: '999', deleted: '[]' }), revision: 2 },
		);
		const base = await readLayer(URL_OF_WORK);
		if (!base.ok) throw new Error(base.detail);

		const moved = await moveLayer(URL_OF_WORK, base.data.entry);

		expect(moved).toEqual({
			ok: false,
			status: 502,
			detail: `the annotator answered a table that is label format 999, and this page reads label format ${VERSION}: reload the page`,
		});
	});
});

describe('fetchDraft', () => {
	it('refuses a draft naming another label format than the page reads, in the words a table is refused in', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async () =>
				Response.json({
					task_id: 't1',
					project_id: 'p1',
					author: 'ada',
					shapes: [],
					links: [],
					revision: 1,
					origin: 'human',
					format_version: 999,
				}),
			),
		);

		expect(await fetchDraft('t1')).toEqual({
			ok: false,
			status: 502,
			detail: `the annotator answered a draft that is label format 999, and this page reads label format ${VERSION}: reload the page`,
		});
	});
});
