/** A listing is admitted to the page's store under the kind of answer it is. */
import { store } from '@workbench/arrow/store';
import { Float32, Table, tableToIPC, vectorFromArray } from 'apache-arrow';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { listDocuments, listRows } from './api';
import { DatasetDescriptorSchema, DatasetView, setActiveView } from './descriptor';

describe('a listing', () => {
	it('is counted under the kind of answer it is, never its door', async () => {
		setActiveView(
			new DatasetView(
				v.parse(DatasetDescriptorSchema, {
					id: 'acme$letters',
					tables: {},
					declared: { identity: { key_fields: ['doc_id'], doc_key: 'doc_id' } },
				}),
			),
		);
		const page = new Table({ x: vectorFromArray([1], new Float32()) });
		page.schema.metadata.set('page', JSON.stringify({ total: 1, page: 1 }));
		const answer = (() =>
			Promise.resolve(
				new Response(new Blob([new Uint8Array(tableToIPC(page, 'stream'))])),
			)) as unknown as typeof fetch;
		await listDocuments(1, 24, answer);
		await listRows(1, 24, [], answer);
		expect(store.stats().kinds).toMatchObject({ documents: 1, rows: 1 });
		expect(Object.keys(store.stats().kinds).filter((kind) => kind.startsWith('/'))).toEqual([]);
	});
});
