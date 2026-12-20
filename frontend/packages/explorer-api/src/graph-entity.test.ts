/**
 * An entity's answer says why its lists stop short: the viewer's `cut` on its `entity` part, which it writes when the
 * graph's queries passed their deadline (`viewer.api.v1.endpoints.graph`).
 */
import { Int64, Schema, Table, Utf8, tableToIPC, vectorFromArray } from 'apache-arrow';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { getGraphEntity } from './api';
import { DatasetDescriptorSchema, DatasetView, setActiveView } from './descriptor';

const ID = 'a000000000000001';

/** One part of the answer: `table` named `name`, with `meta` beside the name. */
function part(table: Table, name: string, meta: Record<string, string> = {}): Uint8Array {
	for (const [key, value] of Object.entries({ part: name, ...meta }))
		table.schema.metadata.set(key, value);
	return tableToIPC(table, 'stream');
}

/** The entity door's answer: its row, then three parts with no rows, `meta` on the row's part. */
function answer(meta: Record<string, string>): typeof fetch {
	const entity = new Table({
		entity_id: vectorFromArray([ID], new Utf8()),
		name: vectorFromArray(['The harbour master'], new Utf8()),
		entity_type: vectorFromArray(['PERSON'], new Utf8()),
		mention_count: vectorFromArray([3n], new Int64()),
	});
	const none = (): Table => new Table(new Schema([]));
	const body = [
		part(entity, 'entity', { built: 'true', ...meta }),
		part(none(), 'clips'),
		part(none(), 'neighbors'),
		part(none(), 'cooccur'),
	];
	return (() =>
		Promise.resolve(
			new Response(new Blob(body.map((bytes) => new Uint8Array(bytes)))),
		)) as unknown as typeof fetch;
}

describe('an entity', () => {
	setActiveView(
		new DatasetView(
			v.parse(DatasetDescriptorSchema, {
				id: 'acme$harbour',
				tables: {},
				declared: { identity: { key_fields: ['doc_id'] } },
			}),
		),
	);

	it('says what stopped its lists, and nothing where they were whole', async () => {
		const stopped = "the graph's query stopped at its deadline of 15 s";
		const cut = await getGraphEntity(ID, answer({ cut: stopped }));
		const whole = await getGraphEntity(ID, answer({}));
		expect([cut.entity?.name, cut.clips, cut.cut]).toEqual(['The harbour master', [], stopped]);
		expect(whole.cut).toBeNull();
	});
});
