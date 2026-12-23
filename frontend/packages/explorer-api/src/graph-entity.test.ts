/**
 * A node of the graph is asked for by whatever id a link or a graph drawn gives it, and one that names none says why, in
 * the words the viewer writes on the answer's `entity` part (`viewer.api.v1.endpoints.graph`).
 */
import { Int64, Schema, Table, Utf8, tableToIPC, vectorFromArray } from 'apache-arrow';
import * as v from 'valibot';
import { describe, expect, it } from 'vitest';

import { getGraphEntity } from './api';
import { DatasetDescriptorSchema, DatasetView, setActiveView } from './descriptor';

const ID = 'Skeppare: å/1&2';

/** One part of the answer: `table` named `name`, with `meta` beside the name. */
function part(table: Table, name: string, meta: Record<string, string> = {}): Uint8Array {
	for (const [key, value] of Object.entries({ part: name, ...meta }))
		table.schema.metadata.set(key, value);
	return tableToIPC(table, 'stream');
}

/** The entity door's answer: its row where one is `found`, then three parts with no rows, `meta` on the row's part. */
function answer(meta: Record<string, string>, found = true): typeof fetch {
	const entity = new Table({
		entity_id: vectorFromArray([ID], new Utf8()),
		name: vectorFromArray(['The harbour master'], new Utf8()),
		entity_type: vectorFromArray(['PERSON'], new Utf8()),
		mention_count: vectorFromArray([3n], new Int64()),
	});
	const none = (): Table => new Table(new Schema([]));
	const body = [
		part(found ? entity : new Table(entity.schema), 'entity', { built: 'true', ...meta }),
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

	it('is asked for by its id whatever it holds, and says why an id names none', async () => {
		const asked: string[] = [];
		const door = answer({});
		const found = await getGraphEntity(ID, (url) => {
			asked.push(new URL(String(url), 'http://viewer').searchParams.get('id') ?? '');
			return door(url);
		});
		const nobody = await getGraphEntity('1', answer({ why: 'the graph holds no node “1”' }, false));

		expect(asked).toEqual([ID]);
		expect([found.entity?.entity_id, found.entity?.name, found.why]).toEqual([
			ID,
			'The harbour master',
			null,
		]);
		expect([nobody.entity, nobody.why]).toEqual([null, 'the graph holds no node “1”']);
	});
});
