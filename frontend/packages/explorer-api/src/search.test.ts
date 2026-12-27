/** What a search asks for, by either of the door's two shapes: its address alone, or a form that carries a picture. */
import { Table, tableToIPC } from 'apache-arrow';
import { beforeEach, expect, it } from 'vitest';
import { search, type SearchSpec } from './api';
import { resetTransport } from './base';

beforeEach(() => resetTransport());

/** What `spec` asks: its address's parameters, and its form's text fields (a file has none). */
async function askedBy(spec: SearchSpec): Promise<{ address: string[][]; form: string[][] }> {
	let asked = { address: [] as string[][], form: [] as string[][] };
	await search(spec, async (input, init) => {
		const body = init?.body;
		asked = {
			address: [...new URL(input, 'http://search.invalid').searchParams],
			form:
				body instanceof FormData
					? [...body].flatMap(([name, value]) => (typeof value === 'string' ? [[name, value]] : []))
					: [],
		};
		return new Response(tableToIPC(new Table({}), 'stream').slice());
	});
	return asked;
}

it('a search with a picture asks all that one without asks, and names its dataset, its table and its filters in the address too', async () => {
	const spec: SearchSpec = {
		q: 'harbour master',
		n: 50,
		mode: 'all',
		phrase: true,
		fuzziness: 2,
		rerank: true,
		rerankN: 10,
		weight: 0.4,
		qVec: 'who keeps the port',
		filters: [
			{ column: 'collection', op: 'eq', value: 'Maps' },
			{ column: 'year', op: 'not_null' },
		],
		dataset: 'lake~acme$letters',
		table: 'pages',
	};
	const place = [
		['dataset', 'lake~acme$letters'],
		['table', 'pages'],
		['filter', '{"column":"collection","op":"eq","value":"Maps"}'],
		['filter', '{"column":"year","op":"not_null"}'],
	];
	const ask = [
		['q', 'harbour master'],
		['n', '50'],
		['mode', 'all'],
		['phrase', 'true'],
		['fuzziness', '2'],
		['rerank', 'true'],
		['rerank_n', '10'],
		['weight', '0.4'],
		['q_vec', 'who keeps the port'],
	].sort();

	const written = await askedBy(spec);
	const pictured = await askedBy({ ...spec, image: new File(['a picture'], 'ship.png') });

	expect([...written.address].sort()).toEqual([...place, ...ask].sort());
	expect({ address: pictured.address, form: [...pictured.form].sort() }).toEqual({
		address: place,
		form: ask,
	});
});
