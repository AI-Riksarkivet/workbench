// Seed-driven stand-ins for the workbench's three services, each on its own port behind the e2e edge,
// as a deployment's HTTPRoutes put them: the viewer (`/api/viewer`), search (`/api/search`) and the
// annotator (`/api/annotator`). Each answers its own paths below that base, as the edge rewrites it.
//
// EVERY CALL IS HELD TO THE SERVICES' RULE (`workbench.governed.deps`), as a deployment configures it for the
// provider that issued the token (`providers.ts`): a token addressed to the workbench's audience; at a provider that
// binds tokens, `Authorization: DPoP <token>` and one `DPoP` proof whose `htm` is the method and whose `htu` is the
// PUBLIC URL the browser called without its query (the edge passes the public base in `x-forwarded-prefix`, as a
// service is configured with `WORKBENCH_PUBLIC_URL`), whose `ath` hashes the token, and whose key is the one the
// token is bound to; at a provider that binds none (`WORKBENCH_DPOP_REQUIRED=false`), a bearer naming no key. A call
// that breaks any rule is refused 401 and recorded as refused. The one door that takes no token is the signed media
// link's GET: the link is the permission.
//
// The dataset list is read from the lakehouse as the person, and an annotation save is written to it as the
// workbench's own client (`mock-lakehouse.ts`); `GET /api/viewer/__lakehouse?sub=<sub>` answers what it admitted.
//
// `GET /api/viewer/__calls?sub=<sub>` answers what every service recorded for one person, so a spec
// can say each call it caused carried a valid proof. `POST /api/viewer/__fault?sub=<sub>&path=<path>&kind=`
// makes one door fail (`fail`), answer that nothing is built there yet (`unbuilt`) or answer 2.5 s late
// (`slow`), for that person only;
// `clear` puts it back. `POST /api/viewer/__cleanup?sub=<sub>&dataset=<id>&table=<table>&below=<n>` removes that
// person's versions of a table below n: a read naming one (`at=<table>@<version>@<commit time>`) is refused 410 `version-gone`, as the
// viewer and search refuse it (`workbench.lancekit.read_at`). A read of the letters' documents names the version it reads
// at, and a person's write of `documents` adds a letter from that version on, so a page reading the older one lists none.
// `POST /api/viewer/__write?sub=<sub>&dataset=<id>&table=<table>&version=<n>[&made=<m>]` writes a table again,
// for that person's reads alone, on the plain table or a described dataset: its latest version (with `made`,
// that of the m-th table made again under its name, so a read naming an earlier one's version is refused 410)
// (`GET /api/datasets/{id}/versions`) says version n, and so do its facts and descriptor read with `?latest=true`; read
// without it they answer the versions that person's open of the dataset holds, as the viewer does (a dataset first read
// is opened at its latest, `heldTables`). `POST /api/viewer/__replica?sub=<sub>` has a second viewer replica answer that
// person from then on, holding their opens at the versions their first reads opened them at. `POST /api/viewer/__unheld?sub=<sub>[&on=0]` has every check of that
// person's answer `held` false, as a replica holding none of their datasets open answers.
// `POST /api/viewer/__reclaim?sub=<sub>&task=<task>` has that person let go of a claim and take
// it again away from the grid (`reclaimElsewhere`), and `POST /api/viewer/__move?sub=<sub>&task=<task>&to=<state>` moves
// an item on away from the grid (`moveElsewhere`); `POST /api/viewer/__work?sub=<sub>&task=<task>&change=<change>`
// changes an item's work away from the grid (`changeWorkElsewhere`), told to the live streams with `&told=1`.
// `POST /api/viewer/__taken?sub=<sub>&task=<task>` gives that person's claim to someone else, told to the live
// streams (`takenElsewhere`).
// `POST /api/viewer/__join?sub=<sub>&of=<host>` puts a second person in the first's world, with their own role on its
// projects (`joinWorld`), and `POST /api/viewer/__live-cut?sub=<sub>` stops the live streams that person holds
// (`cutLive`); every write to the annotator tells the live streams of its world what it changed (`announcing`).
//
// EACH SERVICE HOLDS ITS OWN COPY OF THE ISSUER'S KEY SET, kept per person as the mock issuer keys them (`mock-oidc.ts`),
// and treats a token naming a key it does not hold as `workbench.governed.oidc.OIDCVerifier` does: one forced read
// of the issuer, at most one per `KEY_PACE_MS`, which every such request arriving while it is in flight waits for, up
// to `FORCED_WAITERS` at once. It is refused 401 only when that read found a set without its key; past the cap, with
// the pace spent and no read in flight, or when the read failed (the refresher then asks again after `KEY_RETRY_MS`),
// it is a 503 with `Retry-After`, recorded with status 503.
// `POST /api/viewer/__reread?sub=&service=` is that service's background refresher reading the issuer now, and
// `GET /api/viewer/__keysets?sub=` answers, per service, how many forced reads it made, how many requests waited and
// how many it told to come back.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
	Dictionary,
	Field,
	FixedSizeList,
	Float16,
	Float32,
	Float64,
	Binary,
	Int32,
	Int64,
	List,
	Struct,
	Table,
	Uint32,
	Uint64,
	Utf8,
	type DataType,
	type Vector,
	tableToIPC,
	vectorFromArray,
} from 'apache-arrow';
import { answerBytes, part as named, tableOf } from './arrow-answer';
import { FIRST_KEY, athOf, readToken, verifyProof, type TokenClaims } from './dpop';
import { lakehouseCallsOf, readAsPerson } from './mock-lakehouse';
import { SHAPES, shapeOf } from './providers';
import { annotationsDoor, assistDoor } from './mock-annotations';
import {
	bothWays,
	CROWD,
	neighboursAnswer,
	pathsAnswer,
	rowsAnswer,
	wholeOf,
	type Edge,
	type Entity,
	type Graph,
} from './mock-graph';
import { viewsDoor } from './mock-views';
import { integrityOf, schemaAnswer, type SchemaOf } from './mock-schema';
import { png } from './png';
import { askedDrawing, askedQuery, type AskedQuery } from './mock-query';
import { saying } from './read-summary';
import {
	FILMS_ID,
	FILMS_TABLES,
	descriptorsDoor,
	applying,
	filmsDeclared,
	viewerRecord,
	stampedSuggestion,
	suggestionOf,
} from './mock-descriptors';
import {
	draftOf,
	isFault,
	orgsOf,
	projectRolesOf,
	permissionsOn,
	changeWorkElsewhere,
	isWorkElsewhere,
	judgeDoor,
	samplingDoor,
	moveElsewhere,
	reclaimElsewhere,
	takenElsewhere,
	projectsDoor,
	announcing,
	cutLive,
	joinWorld,
	registerName,
	taskOf,
	writeDraft,
	type Fault,
} from './mock-projects';
import { MOCK_ANNOTATOR_PORT, MOCK_OIDC_PORT, MOCK_SEARCH_PORT, MOCK_VIEWER_PORT } from './ports';
import { tableAt, versionAt, type TableAt } from './table-at';

/** One call as a service saw it. */
export interface Call {
	service: string;
	method: string;
	path: string;
	/** The query string it carried (the viewer records it). */
	query?: string;
	status: number;
	/** Why it was refused, when it was. */
	refused?: string;
	/** The items a signing request named, `<role>:<doc>:<keys>` each (the reels' frames). */
	items?: string[];
}

const ledger = new Map<string, Call[]>();
function record(sub: string, call: Call): void {
	ledger.set(sub, [...(ledger.get(sub) ?? []), call]);
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json', ...headers },
	});

/** `workbench.governed.oidc`'s `FORCED_WAITERS` and `UNKNOWN_KID_REFRESH_INTERVAL_SECONDS`. */
const FORCED_WAITERS = 8;
const KEY_PACE_MS = 30_000;
/** How long the issuer takes to answer a forced read: long enough that a page's parallel reads all meet it in flight. */
const ISSUER_READ_MS = 300;
/** How soon the refresher asks again for a forced read that failed: the verifier's `FETCH_RETRY_SECONDS` (5 s),
 *  shortened so a spec does not wait it out. It is also the `Retry-After` such a request is answered with. */
const KEY_RETRY_MS = 1000;

/** One service's copy of one person's key set, the keys it saw the issuer withdraw, its forced read (whether it read a
 *  set), and what it answered. */
interface KeySet {
	held: Set<string>;
	/** Keys a set this service read held and the `RETIRE_AFTER_READS` reads after it, periodic or forced, all lack:
	 *  `workbench.governed.oidc`'s retired `kid`s, refused at once with no forced read (its cap and age are never
	 *  reached by a spec). */
	retired: Set<string>;
	/** Keys absent from the latest reads, with how many reads running lacked each. */
	absent: Map<string, number>;
	reading: Promise<boolean> | null;
	askedAt: number;
	/** When the refresher asks again for a forced read that failed; 0 when none is pending. */
	retryAt: number;
	waiting: number;
	forced: number;
	waited: number;
	unavailable: number;
}
const keySets = new Map<string, KeySet>();
function keySetOf(service: string, sub: string): KeySet {
	const key = `${service} ${sub}`;
	const found = keySets.get(key);
	if (found) return found;
	const made: KeySet = {
		held: new Set([FIRST_KEY]),
		retired: new Set(),
		absent: new Map(),
		reading: null,
		askedAt: -Infinity,
		retryAt: 0,
		waiting: 0,
		forced: 0,
		waited: 0,
		unavailable: 0,
	};
	keySets.set(key, made);
	return made;
}

async function issuerKeys(sub: string): Promise<Set<string>> {
	const res = await fetch(`http://localhost:${MOCK_OIDC_PORT}/keys?sub=${encodeURIComponent(sub)}`);
	if (!res.ok) throw new Error(`the issuer answered ${res.status}`);
	const body = (await res.json()) as { keys: { kid: string }[] };
	return new Set(body.keys.map((key) => key.kid));
}

/** `workbench.governed.oidc`'s `RETIRE_AFTER_READS`. */
const RETIRE_AFTER_READS = 2;

/** A set the service read replacing the one it held: a key the held set had and the new one lacks is absent from one
 *  read, one absent before and from this read too from one more, and at `RETIRE_AFTER_READS` it is retired; what the
 *  new one holds is neither. */
function publish(set: KeySet, held: Set<string>): void {
	const absent = new Map<string, number>();
	for (const [kid, reads] of set.absent) if (!held.has(kid)) absent.set(kid, reads + 1);
	for (const kid of set.held) if (!held.has(kid)) absent.set(kid, 1);
	for (const kid of held) set.retired.delete(kid);
	set.absent = new Map();
	for (const [kid, reads] of absent) {
		if (reads >= RETIRE_AFTER_READS) set.retired.add(kid);
		else set.absent.set(kid, reads);
	}
	set.held = held;
}

/** The refresher asking the issuer again, `KEY_RETRY_MS` after a forced read failed, until it reads a set. */
function askAgain(set: KeySet, sub: string): void {
	set.retryAt = Date.now() + KEY_RETRY_MS;
	setTimeout(() => {
		issuerKeys(sub).then(
			(held) => {
				publish(set, held);
				set.retryAt = 0;
			},
			() => askAgain(set, sub),
		);
	}, KEY_RETRY_MS);
}

/** What `service` makes of the key `claims` names: held; refused at once when it is retired; refused, only once a
 *  forced read that ended after this request asked read a set without it; or, every other way, come back in
 *  `retryAfter` ms. */
async function keyVerdict(
	service: string,
	claims: TokenClaims,
): Promise<'held' | 'refused' | { retryAfter: number }> {
	const kid = claims.kid ?? FIRST_KEY;
	const set = keySetOf(service, claims.sub);
	if (set.held.has(kid)) return 'held';
	if (set.retired.has(kid)) return 'refused';
	let reading = set.reading;
	if (reading === null) {
		const now = Date.now();
		const paced = set.askedAt + KEY_PACE_MS - now;
		if (paced > 0)
			return { retryAfter: set.retryAt > 0 ? Math.min(paced, set.retryAt - now) : paced };
		set.askedAt = now;
		set.forced += 1;
		reading = (async () => {
			await Bun.sleep(ISSUER_READ_MS);
			try {
				publish(set, await issuerKeys(claims.sub));
				set.retryAt = 0;
				return true;
			} catch {
				askAgain(set, claims.sub);
				return false;
			}
		})().finally(() => {
			set.reading = null;
		});
		set.reading = reading;
	} else if (set.waiting >= FORCED_WAITERS) return { retryAfter: ISSUER_READ_MS };
	set.waiting += 1;
	set.waited += 1;
	try {
		if (!(await reading)) return { retryAfter: KEY_RETRY_MS };
	} finally {
		set.waiting -= 1;
	}
	return set.held.has(kid) ? 'held' : 'refused';
}

/** The person a call's token proves, and the token itself, with its DPoP proof where one is due; or the 401 that
 *  refuses it. */
async function authenticate(
	service: string,
	req: Request,
	url: URL,
): Promise<(TokenClaims & { token: string; host: string }) | Response> {
	const host = req.headers.get('x-forwarded-host') ?? url.host;
	const prefix = req.headers.get('x-forwarded-prefix') ?? '';
	// The path as it came over the wire (`URL.pathname` keeps its percent-encoding), never a decoded one: the services
	// read ASGI's `raw_path`, and the comparison normalises both sides (`dpop.ts`).
	const htu = `http://${host}${prefix}${url.pathname}`;
	const [scheme, token = ''] = (req.headers.get('authorization') ?? '').split(' ');
	const claims = readToken(token);
	const refuse = (reason: string): Response => {
		record(claims?.sub ?? 'unknown', {
			service,
			method: req.method,
			path: url.pathname,
			status: 401,
			refused: reason,
		});
		return json({ detail: reason }, 401, { 'www-authenticate': 'DPoP error="invalid_token"' });
	};
	if (!claims) return refuse('no token, or not one this issuer minted');
	const verdict = await keyVerdict(service, claims);
	if (verdict === 'refused')
		return refuse(
			`the token is signed by a key the service does not hold (${claims.kid ?? FIRST_KEY})`,
		);
	if (verdict !== 'held') {
		keySetOf(service, claims.sub).unavailable += 1;
		record(claims.sub, {
			service,
			method: req.method,
			path: url.pathname,
			status: 503,
			refused: 'the issuer key set is being read',
		});
		return json({ detail: 'The OIDC key set is being read' }, 503, {
			'retry-after': String(Math.max(1, Math.ceil(verdict.retryAfter / 1000))),
		});
	}
	const shape = SHAPES[shapeOf(claims.iss)];
	if (!claims.aud.includes(shape.workbenchAudience))
		return refuse('the token is not addressed to the workbench');
	if (claims.exp < Date.now() / 1000) return refuse('the token expired');
	if (scheme === 'Bearer' && !shape.dpopRequired) {
		if (claims.cnf) return refuse('a DPoP-bound token must be presented with its DPoP proof');
		return { ...claims, token, host };
	}
	if (scheme !== 'DPoP') return refuse('the token is not presented with the DPoP scheme');
	if (req.headers.get('dpop')?.includes(',')) return refuse('more than one DPoP proof');
	try {
		const proof = await verifyProof(req.headers.get('dpop'), req.method, htu);
		if (proof.ath !== athOf(token)) return refuse('ath is not the hash of the access token');
		if (proof.jkt !== claims.cnf?.jkt) return refuse('the token is not bound to the proof key');
	} catch (err) {
		return refuse(`invalid_dpop_proof: ${err instanceof Error ? err.message : String(err)}`);
	}
	return { ...claims, token, host };
}

// ── the seed ────────────────────────────────────────────────────────────────────────────────────

interface Doc {
	doc_id: string;
	title: string;
	collection: string;
	mime: string;
	hue: number;
	/** The document's chunks: its text, a row each. */
	chunks: string[];
}

const DOCS: Doc[] = [
	{
		doc_id: 'letter-001',
		title: 'A letter from the harbour',
		collection: 'Letters',
		mime: 'image/svg+xml',
		hue: 20,
		chunks: ['The ships came into the harbour at dawn.', 'The harbour master counted twelve.'],
	},
	{
		doc_id: 'letter-002',
		title: 'A letter about the harvest',
		collection: 'Letters',
		mime: 'image/svg+xml',
		hue: 140,
		chunks: ['The harvest was late this year.'],
	},
	{
		doc_id: 'map-003',
		title: 'A map of the harbour',
		collection: 'Maps',
		mime: 'image/svg+xml',
		hue: 260,
		chunks: ['Soundings along the harbour mouth.'],
	},
];

/** A table's facts as the viewer's descriptor names them. */
const table = (name: string, rows: number, version: number, columns: string[]) => ({
	name,
	row_count: rows,
	...tableAt(version),
	columns: columns.map((column) => ({
		name: column,
		arrow_type: column === 'duration' ? 'float' : column === 'n_chunks' ? 'int32' : 'string',
		nullable: true,
	})),
	indexes: [],
});

const CHUNK_ROWS = DOCS.reduce((n, d) => n + d.chunks.length, 0);

/** The memos' rows: thirty lines of three memos, more than one browse page holds. */
const MEMOS = Array.from({ length: 30 }, (_, i) => ({
	memo_id: `memo${Math.floor(i / 10)}`,
	line: i % 10,
	title: `Memo ${Math.floor(i / 10) + 1}`,
	text: `Line ${(i % 10) + 1}: the harbour master writes of salt and grain.`,
}));

/** The letters' graph, as the viewer reads one its pipeline stamped by the published contract. */
const LETTERS_GRAPH = {
	nodes: [
		{
			label: 'Entity',
			table: 'kg_entities',
			key: 'entity_id',
			name: 'name',
			type: 'entity_type',
			passage: null,
		},
		{
			label: 'Chunk',
			table: 'kg_chunks',
			key: 'chunk_id',
			passage: { document: 'doc_id', text: 'text', title: 'title' },
		},
	],
	relationships: [
		{
			type: 'MENTIONS',
			table: 'kg_mentions',
			source: 'Entity',
			target: 'Chunk',
			source_key: 'source_entity_id',
			target_key: 'target_chunk_id',
		},
		{
			type: 'RELATIONSHIP',
			table: 'kg_relationships',
			source: 'Entity',
			target: 'Entity',
			source_key: 'source_entity_id',
			target_key: 'target_entity_id',
			description: 'description',
		},
	],
};
/** The maps' graph: two node types, each numbered from 1, found in the rows of the maps themselves. */
const MAPS_GRAPH = {
	nodes: [
		{ label: 'Place', table: 'places', key: 'no', name: 'called', passage: null },
		{ label: 'Building', table: 'buildings', key: 'no', name: 'called', passage: null },
		{
			label: 'Sheet',
			table: 'chunks',
			key: 'chunk_id',
			passage: { document: 'doc_id', text: 'text', title: 'title' },
		},
	],
	relationships: [
		{
			type: 'STANDS_ON',
			table: 'buildings',
			source: 'Building',
			target: 'Place',
			source_key: 'no',
			target_key: 'stands_on',
		},
		{
			type: 'DRAWN_ON',
			table: 'drawn_on',
			source: 'Place',
			target: 'Sheet',
			source_key: 'place',
			target_key: 'sheet',
		},
	],
};

/** The lakehouse's datasets: the letters (documents, chunks, thumbnails and an atlas), the maps, the notes (none of
 *  them), and the memos (a corpus of texts). */
const DATASETS = {
	'lake~acme$letters': {
		tables: {
			documents: table('documents', DOCS.length, 3, ['doc_id', 'title', 'collection', 'mime']),
			chunks: table('chunks', CHUNK_ROWS, 3, ['doc_id', 'chunk_id', 'title', 'text', 'duration']),
			kg_entities: table('kg_entities', 6, 1, ['entity_id', 'name', 'entity_type']),
			kg_chunks: table('kg_chunks', 4, 1, ['chunk_id', 'doc_id', 'text', 'title']),
			kg_mentions: table('kg_mentions', 11, 1, ['source_entity_id', 'target_chunk_id']),
			kg_relationships: table('kg_relationships', 4, 1, [
				'source_entity_id',
				'target_entity_id',
				'description',
			]),
		},
		capabilities: ['search', 'atlas'],
		declared: {
			identity: { doc_key: 'doc_id', key_fields: ['doc_id', 'chunk_id'] },
			document: { table: 'documents', media_blob: 'media', mime: 'mime', thumbnail: 'thumb' },
			display: {
				title: ['title'],
				body: 'text',
				caption: 'caption',
				metadata: [{ field: 'collection', label: 'Collection' }],
			},
			atlas: [{ name: 'umap', x: 'x', y: 'y', cluster: 'topic', table: 'chunks' }],
			search: { row_table: 'chunks', fts: { table: 'chunks', column: 'text' } },
			sampling: { embeddings: { table: 'chunks', column: 'embedding', model: 'mock-embedder' } },
			capabilities: { topics: 'topics.tree' },
			graph: LETTERS_GRAPH,
		},
	},
	// A second dataset with an atlas and a graph of its own, so moving between two datasets shows each
	// page drawing the one it is on. Its atlas groups its points by nothing.
	'lake~acme$maps': {
		tables: {
			documents: table('documents', 1, 2, ['doc_id', 'title', 'collection', 'mime']),
			// Its text index keeps no word positions, so it finds no phrase.
			chunks: {
				...table('chunks', 1, 2, ['doc_id', 'chunk_id', 'title', 'text']),
				indexes: [
					{ name: 'text_idx', index_type: 'Inverted', columns: ['text'], positions: false },
				],
			},
			places: table('places', 1, 1, ['no', 'called']),
			buildings: table('buildings', 1, 1, ['no', 'called', 'stands_on']),
			drawn_on: table('drawn_on', 3, 1, ['place', 'sheet']),
		},
		capabilities: ['search', 'atlas'],
		declared: {
			identity: { doc_key: 'doc_id', key_fields: ['doc_id', 'chunk_id'] },
			document: { table: 'documents', media_blob: 'media', mime: 'mime', thumbnail: 'thumb' },
			display: { title: ['title'], body: 'text', metadata: [] },
			atlas: [{ name: 'umap', x: 'x', y: 'y', cluster: null, table: 'chunks' }],
			search: { row_table: 'chunks', fts: { table: 'chunks', column: 'text' } },
			graph: MAPS_GRAPH,
		},
	},
	// A film corpus whose points are chunks with a frame each (`frames`), in two groups far apart, so a camera
	// zoomed into one shows none of the other: the atlas's pictures are asked for only for what is in view.
	'lake~acme$reels': {
		tables: {
			documents: table('documents', 1, 2, ['doc_id', 'title', 'collection', 'mime', 'n_chunks']),
			chunks: table('chunks', 32, 2, ['doc_id', 'chunk_id', 'title', 'text']),
		},
		capabilities: ['search', 'atlas'],
		declared: {
			identity: { doc_key: 'doc_id', key_fields: ['doc_id', 'chunk_id'] },
			document: { table: 'documents', media_blob: 'media', mime: 'mime', thumbnail: 'thumb' },
			// How many chunks a reel has is the documents' alone, so no number of the map's.
			display: {
				title: ['title'],
				body: 'text',
				metadata: [{ field: 'n_chunks', label: 'Chunks' }],
			},
			atlas: [{ name: 'umap', x: 'x', y: 'y', cluster: 'topic', table: 'chunks' }],
			search: { row_table: 'chunks', fts: { table: 'chunks', column: 'text' } },
			capabilities: { frames: 'chunks.frame' },
		},
	},
	'lake~acme$notes': {
		tables: { notes: table('notes', 0, 1, ['note_id', 'text']) },
		capabilities: [],
		declared: { identity: { doc_key: 'note_id', key_fields: ['note_id'] }, atlas: [] },
	},
	// A corpus of texts: a row table and no document, so its items are its rows (`GET /api/rows`).
	'lake~acme$memos': {
		tables: { memos: table('memos', MEMOS.length, 2, ['memo_id', 'line', 'title', 'text']) },
		capabilities: ['search'],
		declared: {
			identity: { doc_key: 'memo_id', key_fields: ['memo_id', 'line'] },
			display: { title: ['title'], body: 'text', metadata: [] },
			atlas: [],
			search: { row_table: 'memos', fts: { table: 'memos', column: 'text' } },
		},
	},
} as const;

/** What the list says a described dataset is, read from its descriptor as the viewer reads it
 *  (`viewer.api.v1.endpoints.datasets._shown`). */
function shownOf(id: keyof typeof DATASETS) {
	const { declared } = DATASETS[id];
	const document = 'document' in declared ? declared.document : null;
	return {
		kind: document ? 'image' : 'search' in declared ? 'text' : null,
		pictures_by: document ? declared.identity.doc_key : null,
		atlas: declared.atlas.length > 0,
	};
}

/** A dataset with no workbench descriptor, in a read-only lance-namespace source: shown as a plain table, its
 *  rows read from its schema (`viewer.services.plain_rows`). Its note column carries a full-text index and its
 *  embedding a vector index, so search and similar rows work; its tags are a list, which Lance does not order. */
const PLAIN_ID = 'archive~field$survey';
const PLAIN_TABLE = 'observations';
/** What a filter may ask of a column, by its kind (`workbench.lancekit.row_filters.operators_of`). */
const OPERATORS: Record<string, string[]> = {
	text: ['contains', 'eq', 'ne', 'is_null', 'not_null'],
	integer: ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'is_null', 'not_null'],
	vector: ['is_null', 'not_null'],
	blob: ['is_null', 'not_null'],
};
const column = (
	name: string,
	arrow_type: string,
	kind: string,
	extra: Record<string, unknown> = {},
) => ({
	name,
	arrow_type,
	kind,
	sortable: false,
	text_search: false,
	similar: false,
	dim: null,
	operators: OPERATORS[kind] ?? [],
	...extra,
});
const PLAIN_COLUMNS = [
	column('n', 'int64', 'integer', { sortable: true }),
	column('note', 'string', 'text', { sortable: true, text_search: true }),
	column('tags', 'list<item: string>', 'json'),
	column('embedding', 'fixed_size_list<item: float>[4]', 'vector', { similar: true, dim: 4 }),
	column('image', 'extension<lance.blob.v2<BlobType>>', 'blob'),
	column('site', 'string', 'text', { sortable: true }),
	column('src', 'string', 'text', { sortable: true }),
	column('dst', 'string', 'text', { sortable: true }),
	column('place', 'string', 'text', { sortable: true }),
];
const PLAIN_ROWS = [
	{
		n: 3,
		note: 'salt in the harbour',
		tags: '["coast"]',
		site: 'Visby',
		src: 'Visby',
		dst: 'Kalmar',
		place: 'Sverige/Gotland/Visby',
	},
	{
		n: 1,
		note: 'iron to the works',
		tags: '["inland"]',
		site: 'Kalmar',
		src: 'Kalmar',
		dst: 'Visby',
		place: 'Sverige/Småland/Kalmar',
	},
	{
		n: 4,
		note: 'salt and grain',
		tags: '["coast","trade"]',
		site: 'Visby',
		src: 'Visby',
		dst: 'Lübeck',
		place: 'Sverige/Gotland/Visby',
	},
	{
		n: 2,
		note: 'letters from the governor',
		tags: '[]',
		site: 'Uppsala',
		src: 'Uppsala',
		dst: 'Visby',
		place: 'Sverige/Uppland/Uppsala',
	},
].map((row, rowid) => ({
	rowid,
	cells: {
		...row,
		embedding: { dim: 4, head: [rowid, 0.5, 0.25, 0] },
		image: { size: 1024 + rowid },
	} as Record<string, unknown>,
	media: {},
	score: null as number | null,
}));
const READ_ONLY =
	'Archive can be read here but not labeled: whoever runs the workbench may allow labeling it';
const NOT_WRITTEN =
	'the catalog lists it, but holds no version of it to read: declared and never written, or its data removed';
const REFUSED_EVERY_TABLE =
	'the catalog lists its tables, but does not let you read the rows of any of them';
/** Lakehouse datasets nobody can open, as the dev estate's `lake~acme$gold` and `beta$locked`, each answered
 *  the way the real viewer answers them: its own page is refused with why (404 for nothing to read, 403 for
 *  every table's rows refused by the catalog), and the list's own read of it (`/summary`) answers that reason
 *  with no failed request. `gold` and `locked` are listed as a fresh viewer lists them, knowing nothing until
 *  something opens them; `silver` as one the reader opened within the minute, the reason on the listing. */
const UNOPENABLE: Record<
	string,
	{ tables: string[]; listed: string | null; reason: string; status: 403 | 404 }
> = {
	'lake~acme$gold': { tables: ['pages'], listed: null, reason: NOT_WRITTEN, status: 404 },
	'lake~acme$silver': {
		tables: ['pages', 'words'],
		listed: NOT_WRITTEN,
		reason: NOT_WRITTEN,
		status: 404,
	},
	'lake~acme$locked': {
		tables: ['ledger'],
		listed: null,
		reason: REFUSED_EVERY_TABLE,
		status: 403,
	},
};

const PLAIN_FACTS = {
	id: PLAIN_ID,
	source: 'archive',
	kind: 'namespace',
	stamped: false,
	tables: {
		[PLAIN_TABLE]: {
			name: PLAIN_TABLE,
			row_count: PLAIN_ROWS.length,
			...tableAt(3),
			columns: PLAIN_COLUMNS.map((c) => ({
				name: c.name,
				arrow_type: c.arrow_type,
				nullable: true,
			})),
			// Written in three appends and one row deleted since, its note index built before the last append: what the
			// schema says of a table that is fragmented and an index behind it.
			fragments: 3,
			deleted_rows: 1,
			stable_row_ids: true,
			indexes: [
				{
					name: 'note_idx',
					index_type: 'Inverted',
					columns: ['note'],
					indexed_rows: PLAIN_ROWS.length - 1,
					unindexed_rows: 1,
				},
				{
					name: 'embedding_idx',
					index_type: 'Vector',
					columns: ['embedding'],
					indexed_rows: PLAIN_ROWS.length,
					unindexed_rows: 0,
				},
			],
		},
	},
	capabilities: [],
	problem: null,
	unreadable: { drafts: NOT_WRITTEN },
	read_only: READ_ONLY,
	setup_limits: { vector_max_dim: 2048 },
};

/** The plain table's columns with the types Lance reads them as: its row id, its integer, text, list, vector and
 *  blob (as its size alone) columns, and a search's score or a ranking's distance. */
const PLAIN_TYPES: Record<string, DataType> = {
	_rowid: new Uint64(),
	n: new Int64(),
	note: new Utf8(),
	tags: new List(new Field('item', new Utf8(), true)),
	embedding: new FixedSizeList(4, new Field('item', new Float32(), true)),
	image: new Struct([new Field('size', new Uint64(), true)]),
	site: new Utf8(),
	src: new Utf8(),
	dst: new Utf8(),
	place: new Utf8(),
	_score: new Float32(),
	_distance: new Float32(),
};

type PlainRow = (typeof PLAIN_ROWS)[number];

/** The row whose image is a file its table only links to: a page of rows does not say its size, its own row and its link do. */
const LINKED = 2;
const imageSize = (rowid: number): number => (rowid === LINKED ? 2048 : 1024 + rowid);

/** Rows of the plain table as the viewer answers them (`docs/design/data-path.md` §5): one Arrow stream, `page` in its
 *  metadata. A page reads no vector (`unread`); a row's detail reads every column. `score` names the column a search
 *  or a ranking adds. */
function plainAnswer(
	rows: readonly PlainRow[],
	page: Record<string, unknown>,
	{
		detail = false,
		score = null,
	}: { detail?: boolean; score?: '_score' | '_distance' | null } = {},
): Uint8Array {
	const cells = rows.map((r) => ({
		_rowid: BigInt(r.rowid),
		n: BigInt(Number(r.cells.n)),
		note: r.cells.note,
		tags: JSON.parse(String(r.cells.tags)) as string[],
		embedding: detail ? [r.rowid, 0.5, 0.25, 0] : null,
		image: { size: detail || r.rowid !== LINKED ? BigInt(imageSize(r.rowid)) : null },
		site: r.cells.site,
		src: r.cells.src,
		dst: r.cells.dst,
		place: r.cells.place,
		...(score ? { [score]: r.score } : {}),
	}));
	const columns = ['_rowid', ...PLAIN_COLUMNS.map((c) => c.name), ...(score ? [score] : [])];
	const envelope = {
		table: PLAIN_TABLE,
		qualified: `${PLAIN_ID}$${PLAIN_TABLE}`,
		...tableAt(3),
		columns: PLAIN_COLUMNS,
		max_offset: 100_000,
		unread: detail ? [] : ['embedding'],
		ranked_by: score,
		...page,
	};
	return answerBytes(
		tableOf(cells, {
			columns,
			types: PLAIN_TYPES,
			metadata: {
				page: JSON.stringify(envelope),
				// What each row's blob cell sniffs as: a picture, and the last row a recording.
				...(detail
					? { media: JSON.stringify({ image: rows[0]?.rowid === 3 ? 'audio/wav' : 'image/png' }) }
					: {}),
			},
		}),
	);
}

type AskedFilter = { column: string; op: string; value?: string };

/** The filters a rows read asks. */
const askedFilters = (params: URLSearchParams): AskedFilter[] =>
	params.getAll('filter').map((one) => JSON.parse(one) as AskedFilter);

/** The first filter the viewer would refuse, as it words it: a number's value that is none. */
function refusedFilter(params: URLSearchParams): object | null {
	const wrong = askedFilters(params).find(
		(f) =>
			['n', 'chunk_id'].includes(f.column) && f.value !== undefined && !/^-?\d+$/.test(f.value),
	);
	return wrong
		? {
				type: 'about:blank#filter-refused',
				title: 'Unprocessable Content',
				status: 422,
				detail: `column '${wrong.column}' holds whole numbers, and '${wrong.value}' is not one`,
				filter: { column: wrong.column, op: wrong.op, value: wrong.value ?? null },
			}
		: null;
}

/** Whether a row of `cells` meets a filter; no table here holds a null. */
function meets(
	cells: Readonly<Record<string, unknown>>,
	{ column: name, op, value = '' }: AskedFilter,
): boolean {
	const cell = cells[name];
	const order = typeof cell === 'number' ? cell - Number(value) : 0;
	const tests: Record<string, boolean> = {
		eq: String(cell) === value,
		ne: String(cell) !== value,
		contains: String(cell).includes(value),
		lt: order < 0,
		lte: order <= 0,
		gt: order > 0,
		gte: order >= 0,
		is_null: false,
		not_null: true,
	};
	return tests[op] ?? false;
}

/** What a column holds, as the values door counts it: its names, the most frequent first, or its least and greatest. */
function valuesHeld(name: string, held: readonly unknown[]) {
	const numbers = held.every((value) => typeof value === 'number');
	const counts = new Map<string, number>();
	if (!numbers)
		for (const value of held) counts.set(String(value), (counts.get(String(value)) ?? 0) + 1);
	const listed = [...counts].sort(([a, m], [b, n]) => n - m || (a < b ? -1 : 1));
	const [least, greatest] = numbers
		? [Math.min(...(held as number[])), Math.max(...(held as number[]))]
		: [null, null];
	return {
		column: name,
		kind: numbers ? 'number' : 'category',
		whole: numbers,
		edges: numbers ? [least, greatest] : [],
		least,
		greatest,
		categories: listed.map(([value]) => value),
		counts: numbers ? [held.length] : listed.map(([, count]) => count),
		others: 0,
		missing: 0,
		read: held.length,
		rows: held.length,
		gone: 0,
		cut: [],
	};
}

/** One page of the plain table, as the viewer answers it: filtered, then sorted, searched or ranked. */
function plainPage(params: URLSearchParams): Uint8Array {
	const offset = Number(params.get('offset') ?? 0);
	const limit = Number(params.get('limit') ?? 50);
	const filters = askedFilters(params);
	let rows = PLAIN_ROWS.filter((row) => filters.every((f) => meets(row.cells, f)));
	const q = params.get('q');
	const near = params.get('near');
	const sort = params.get('sort');
	if (q) {
		rows = rows.filter((r) => String(r.cells.note).includes(q)).map((r) => ({ ...r, score: 0.5 }));
	} else if (near !== null) {
		rows = rows
			.filter((r) => r.rowid !== Number(near))
			.map((r, i) => ({ ...r, score: 0.1 * (i + 1) }));
	} else if (sort === 'n' || sort === 'note') {
		rows.sort((a, b) => (String(a.cells[sort]) < String(b.cells[sort]) ? -1 : 1));
		if (params.get('order') === 'desc') rows.reverse();
	}
	return plainAnswer(
		rows.slice(offset, offset + limit),
		{ total: rows.length, offset, limit },
		{ score: q ? '_score' : near !== null ? '_distance' : null },
	);
}

/** The films' facts for one person: a plain table until they describe it, then media a person described. */
function filmsFacts(sub: string, url: URL) {
	const described = viewerRecord(sub, url) !== null;
	return {
		id: FILMS_ID,
		source: 'lake',
		kind: 'sjobod',
		stamped: described,
		declared_by: described ? 'person' : null,
		tables: FILMS_TABLES,
		capabilities: described ? ['search'] : [],
		problem: null,
		unreadable: {},
		read_only: null,
		setup_limits: { vector_max_dim: 2048 },
	};
}

// ── a plain table's set-up reads (`viewer.api.v1.endpoints.derived_views`) ─────────────────────

const plainCells = PLAIN_ROWS.map((r) => r.cells as Record<string, string | number>);
const extent = { total: PLAIN_ROWS.length, read: PLAIN_ROWS.length, sampled: false, cut: null };

/** What the viewer's profile says of the plain table: each column's kind and what its four rows hold. */
function plainProfile(): unknown {
	const profiled = PLAIN_COLUMNS.map((c) => {
		const values =
			c.kind === 'text' || c.kind === 'integer' ? plainCells.map((r) => String(r[c.name])) : [];
		const distinct = new Set(values);
		const separated = values.filter((v) => v.includes('/')).length / (values.length || 1);
		return {
			name: c.name,
			kind: c.kind,
			arrow_type: c.arrow_type,
			dim: c.dim,
			distinct: values.length ? distinct.size : null,
			distinct_capped: false,
			nulls: 0,
			separator: separated > 0 ? '/' : null,
			separated,
			examples: [...distinct].sort().slice(0, 3),
			refers_to: {},
		};
	});
	return { table: PLAIN_TABLE, ...tableAt(3), extent, columns: profiled };
}

/** The atlas the plain table's vector draws: four points, coloured and labelled by the picked columns. */
function plainAtlas(params: URLSearchParams): Uint8Array {
	const color = params.get('color');
	const label = params.get('label');
	// oxlint-disable-next-line typescript/no-explicit-any -- a table of several column types, as `new Table` takes it
	const columns: Record<string, Vector<any>> = {
		x: vectorFromArray([-0.8, 0.6, -0.05, 0.9], new Float16()),
		y: vectorFromArray([0.5, -0.6, 0.02, 0.2], new Float16()),
		rowid: vectorFromArray(
			PLAIN_ROWS.map((r) => BigInt(r.rowid)),
			new Int64(),
		),
	};
	if (color) {
		columns.color = vectorFromArray(
			plainCells.map((r) => (color === 'n' ? r[color] : String(r[color]))),
			color === 'n' ? new Float32() : new Dictionary(new Utf8(), new Int32()),
		);
	}
	if (label) {
		columns.label = vectorFromArray(
			plainCells.map((r) => String(r[label])),
			new Dictionary(new Utf8(), new Int32()),
		);
	}
	const table = new Table(columns);
	const meta = table.schema.metadata;
	for (const [key, value] of Object.entries({
		count: '4',
		total: '4',
		read: '4',
		sampled: 'false',
		method: params.get('vector') ? 'pca' : 'columns',
		...(params.get('vector') ? { variance: '0.9100' } : {}),
		...(color ? { color_kind: color === 'n' ? 'number' : 'category' } : {}),
	})) {
		meta.set(key, value);
	}
	return tableToIPC(table, 'stream');
}

/** A graph node's typed key, as the viewer keys it: `i:` for an integer column, `s:` for text. */
const graphKey = (column: string, value: string | number | undefined): string =>
	`${PLAIN_COLUMNS.find((c) => c.name === column)?.kind === 'integer' ? 'i' : 's'}:${value}`;

/** The rows of the plain table whose from or to names the graph's node `key`. */
function rowsNaming(key: string, source: string, target: string): number[] {
	return PLAIN_ROWS.flatMap((r, i) =>
		graphKey(source, plainCells[i]?.[source]) === key ||
		graphKey(target, plainCells[i]?.[target]) === key
			? [r.rowid]
			: [],
	);
}

/** The graph the picked from and to columns link, each node with the rows that name it. */
function plainGraph(params: URLSearchParams) {
	const source = params.get('source') ?? '';
	const target = params.get('target') ?? '';
	const edges = plainCells.map((r) => ({
		source: graphKey(source, r[source]),
		target: graphKey(target, r[target]),
		description: '',
	}));
	const ids = [...new Set(edges.flatMap((e) => [e.source, e.target]))].sort();
	const sources = new Set(edges.map((e) => e.source));
	return {
		built: true,
		nodes: ids.map((id) => {
			const naming = rowsNaming(id, source, target);
			return {
				id,
				name: id.slice(2),
				type: '',
				mentions: BigInt(edges.filter((e) => e.source === id || e.target === id).length),
				rows: BigInt(naming.length),
				first: BigInt(naming[0] ?? 0),
			};
		}),
		edges,
		diagnostics: {
			extent,
			nodes: ids.length,
			edges: edges.length,
			null_rows: 0,
			dropped_weights: 0,
			self_loops: 0,
			unmatched_targets: [...new Set(edges.map((e) => e.target))].filter((t) => !sources.has(t))
				.length,
			mixed_types: false,
			clipped_keys: 0,
			cut_nodes: 0,
			cut_edges: 0,
		},
	};
}

/** The rows the graph door's nodes `key` stand for. */
const plainGraphRows = (params: URLSearchParams): number[] =>
	[
		...new Set(
			params
				.getAll('key')
				.flatMap((key) => rowsNaming(key, params.get('source') ?? '', params.get('target') ?? '')),
		),
	].toSorted((a, b) => a - b);

interface PlainNode {
	name: string;
	id?: string;
	value?: number;
	rows: number;
	children?: PlainNode[];
}

/** A path's levels as the viewer reads them: split at the separator, empty levels dropped. */
const levelsOf = (path: string, separator: string): string[] =>
	path.split(separator).filter((level) => level !== '');

/** The tree the picked path column nests, each node keyed by its levels and counting the rows below it. */
function plainTree(params: URLSearchParams) {
	const column = params.get('node') ?? '';
	const separator = params.get('separator') ?? '/';
	const root: PlainNode = { name: 'All rows', rows: 0, children: [] };
	let nodes = 0;
	for (const r of plainCells) {
		let here = root;
		const levels = levelsOf(String(r[column]), separator);
		root.rows += 1;
		levels.forEach((level, depth) => {
			const id = JSON.stringify({ path: levels.slice(0, depth + 1) });
			here.children ??= [];
			let next = here.children.find((c) => c.id === id);
			if (!next) {
				next = { name: level, id, rows: 0 };
				here.children.push(next);
				nodes += 1;
			}
			next.rows += 1;
			here = next;
		});
		here.value = (here.value ?? 0) + 1;
	}
	return {
		built: true,
		hierarchy: root,
		noise_label: '',
		diagnostics: {
			extent,
			nodes,
			roots: 1,
			orphans: 0,
			cycles: 0,
			null_rows: 0,
			dropped_sizes: 0,
			clipped: 0,
			depth: 3,
			cut_nodes: 0,
		},
	};
}

/** The rows of the plain table at or under the path tree's node `key`. */
function plainTreeRows(params: URLSearchParams): number[] {
	const column = params.get('node') ?? '';
	const separator = params.get('separator') ?? '/';
	const { path } = JSON.parse(params.get('key') ?? '{"path":[]}') as { path: string[] };
	return PLAIN_ROWS.flatMap((r, i) => {
		const levels = levelsOf(String(plainCells[i]?.[column]), separator);
		return path.every((level, at) => levels[at] === level) ? [r.rowid] : [];
	});
}

/** One page of the rows a node stands for, as the node-rows doors answer it: the plain rows' answer, with what the
 *  node's rows were decided over (`extent`) in its page. */
function nodePage(rowids: number[], params: URLSearchParams): Uint8Array {
	const offset = Number(params.get('offset') ?? 0);
	const limit = Number(params.get('limit') ?? 50);
	const rows = PLAIN_ROWS.filter((r) => rowids.includes(r.rowid));
	return plainAnswer(rows.slice(offset, offset + limit), {
		total: rows.length,
		offset,
		limit,
		extent,
	});
}

// ── the demo's plain tables, as the viewer itself answers them (`tests/derived_recording.py`) ────────────

/** One answer the viewer gave: JSON, or an Arrow IPC stream in base64. */
type Recorded = { json: unknown } | { arrow: string } | { bytes: string };

/** An answer's key: its path and its query's parameters, decoded and sorted, as the recording keys it. */
const seededKey = (path: string, params: URLSearchParams): string =>
	`${decodeURIComponent(path)}\u0000${JSON.stringify(
		[...params.entries()]
			// The versions a read names (`at=`) are the page's, which the recording was not read at.
			.filter(([name]) => name !== 'at')
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
	)}`;

/** The recording, written by `scripts/record_derived_answers.py` and held to the viewer by its own suite. */
const SEEDED = new Map(
	Object.entries(
		JSON.parse(readFileSync(new URL('./seeded-answers.json', import.meta.url), 'utf8')) as Record<
			string,
			Recorded
		>,
	).map(([key, answer]) => {
		const [path = '', query = ''] = key.split('?');
		return [seededKey(path, new URLSearchParams(query)), answer] as const;
	}),
);
/** What the viewer answers of the labels published from a dataset (`tests/labels_recording.py`): its publishes, and an
 *  item's labels or a count, none recorded for an item the recording does not hold. */
function publishedLabels(url: URL): Response | null {
	const [, , , id = '', labels, door] = url.pathname.split('/');
	if (labels !== 'labels') return null;
	const list = `/api/datasets/${id}/labels`;
	const listed = SEEDED.get(seededKey(list, new URLSearchParams()));
	const { publishes } = (listed && 'json' in listed ? listed.json : { publishes: [] }) as {
		publishes: unknown[];
	};
	if (door === undefined) return json({ publishes, said: [] });
	const answer = SEEDED.get(seededKey(url.pathname, url.searchParams));
	return answer && !('bytes' in answer)
		? recordedAnswer(answer)
		: json({ detail: `not recorded: ${url.pathname}${url.search}` }, 404);
}

/** The recording and the film the canvas specs label: their media, served by the signed link as the viewer serves
 *  it. The film is its recorded WebM; the recording a WAV of tones of its own six seconds (the recording records the
 *  waveform the viewer decodes, `/peaks`, not the recording's bytes). */
const TIMED_MEDIA: Record<string, () => { body: Uint8Array; type: string }> = {
	c41f0e2a9b7d3e15: () => ({ body: toneWav(6), type: 'audio/wav' }),
	f1a07c3e9d2b4e68: () => {
		const answer = SEEDED.get(seededKey('/__media/f1a07c3e9d2b4e68', new URLSearchParams()));
		const bytes = answer && 'bytes' in answer ? String(answer.bytes) : '';
		return { body: Uint8Array.from(Buffer.from(bytes, 'base64')), type: 'video/webm' };
	},
};

/** A mono 16-bit WAV of a 220 Hz tone swelling and fading, `seconds` long, at 8 kHz. */
function toneWav(seconds: number): Uint8Array {
	const rate = 8000;
	const count = rate * seconds;
	const wav = Buffer.alloc(44 + count * 2);
	wav.write('RIFF', 0);
	wav.writeUInt32LE(36 + count * 2, 4);
	wav.write('WAVEfmt ', 8);
	wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20);
	wav.writeUInt16LE(1, 22);
	wav.writeUInt32LE(rate, 24);
	wav.writeUInt32LE(rate * 2, 28);
	wav.writeUInt16LE(2, 32);
	wav.writeUInt16LE(16, 34);
	wav.write('data', 36);
	wav.writeUInt32LE(count * 2, 40);
	for (let i = 0; i < count; i += 1) {
		const t = i / rate;
		wav.writeInt16LE(
			Math.round(9000 * Math.sin(2 * Math.PI * 220 * t) * (0.5 + 0.5 * Math.sin(2 * Math.PI * t))),
			44 + i * 2,
		);
	}
	return Uint8Array.from(wav);
}

/** The links signed for the timed media, by token. */
const signedTimed = new Map<string, { doc: string; exp: number }>();

/** The recorded datasets: a read of theirs the recording lacks is refused, not answered by another mock. */
const SEEDED_DATASETS = ['seeded~field$survey', 'loose~'];

type DatasetId = keyof typeof DATASETS;
const isDataset = (id: string | null): id is DatasetId => id !== null && id in DATASETS;

/** A small picture per document, so a thumbnail and its media are visibly that document's; a chunk's frame turns the
 *  document's hue by its chunk, so each page of a document is visibly its own. */
const picture = (doc: Doc, role: string, chunk = 0): string =>
	`<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160">` +
	`<rect width="160" height="160" fill="hsl(${doc.hue + chunk * 120} 60% 45%)"/>` +
	`<text x="80" y="88" font-size="16" text-anchor="middle" fill="white">${doc.doc_id} ${role}</text></svg>`;

/** The signed links this viewer handed out: the link names one cell and is its own permission. */
const signed = new Map<string, { doc: Doc; role: string; chunk: number; exp: number }>();
/** How long a person's links serve, in seconds: 300, as the viewer's default, unless a spec shortens its
 *  own (`/__ttl`) to see a link expire in real time without touching another spec's. */
const ttl = new Map<string, number>();

/** One chunk of a document: a row of the chunks table. */
interface Chunk {
	doc: Doc;
	chunk_id: number;
}

const CHUNKS: Chunk[] = DOCS.flatMap((doc) => doc.chunks.map((_, chunk_id) => ({ doc, chunk_id })));

/** A row of the chunks table, as the viewer and search answer it. A chunk past a document's own is one of
 *  the atlas's further points, a passage with no frame. */
const chunkRow = ({ doc, chunk_id }: Chunk, score?: number) => ({
	doc_id: doc.doc_id,
	chunk_id,
	title: doc.title,
	// Where in its document the chunk is, in the words a person reads: what names an item in a project's queue.
	caption: `${doc.title} · page ${chunk_id + 1}`,
	text: doc.chunks[chunk_id] ?? `Passage ${chunk_id} of ${doc.title.toLowerCase()}.`,
	collection: doc.collection,
	...(score === undefined ? {} : { _score: score }),
});

/** The columns a filter of the chunks may name, as the viewer offers them. */
const CHUNK_COLUMNS = [
	{ ...column('title', 'string', 'text'), described: true },
	{ ...column('chunk_id', 'int64', 'integer'), described: false },
	{ ...column('text', 'string', 'text'), described: false },
	{ ...column('topic', 'string', 'text'), described: false },
].map(({ name, arrow_type, kind, operators, described }) => ({
	name,
	arrow_type,
	kind,
	operators,
	described,
}));

/** Whether the words and the filters a read asks (`q`, `phrase`, `filter`) admit a chunk: any of the words in its
 *  text, the one column the search reads, or for a phrase the words side by side, and every filter. A topic is the
 *  collection its document is in. */
function admitted(chunk: Chunk, params: URLSearchParams): boolean {
	const { title, text, chunk_id, doc_id } = chunkRow(chunk);
	const q = (params.get('q') ?? '').toLowerCase();
	const sought = params.get('phrase') === 'true' ? [q] : q.split(/\s+/);
	const read = text.toLowerCase();
	return (
		sought.some((words) => read.includes(words)) &&
		askedFilters(params).every((filter) =>
			meets({ title, text, chunk_id, doc_id, topic: chunk.doc.collection }, filter),
		)
	);
}

/** The rows `rowids` of `total` as a match door answers them: one block, their places in it ascending. */
const matchesAnswer = (rowids: readonly number[], total: number): Uint8Array =>
	answerBytes(
		tableOf(
			rowids.length === 0
				? []
				: [{ block: 0n, rows: new Uint8Array(new Uint16Array(rowids).buffer) }],
			{
				columns: ['block', 'rows'],
				types: { block: new Int64(), rows: new Binary() },
				metadata: { matched: String(rowids.length), total: String(total) },
			},
		),
	);

// ── the atlas ───────────────────────────────────────────────────────────────────────────────────

type Point = Chunk & {
	cluster: number | null;
	x: number;
	y: number;
	/** What it is about, by a channel's name. */
	channels?: Record<string, string>;
};

/** The `umap` space's points: in `lake~acme$letters` sixty, every chunk first, then further passages, in
 *  three clusters; in `lake~acme$maps` twenty-four, in none. */
const pointsOf = (dataset: string | null): Point[] =>
	dataset === 'lake~acme$maps'
		? MAP_POINTS
		: dataset === REELS
			? REEL_POINTS
			: dataset === CROWDED
				? CROWDED_POINTS
				: dataset === TOPICAL
					? TOPICAL_POINTS
					: POINTS;

const REELS = 'lake~acme$reels';
/** The reels' points: chunks 0 to 15 on a grid one unit apart about x = -40, chunks 100 to 115 about x = 40. */
const REEL_POINTS: Point[] = Array.from({ length: 32 }, (_, i) => {
	const far = i >= 16;
	const j = i % 16;
	return {
		doc: DOCS[0]!,
		chunk_id: (far ? 100 : 0) + j,
		cluster: far ? 1 : 0,
		x: (far ? 40 : -40) + (j % 4) - 1.5,
		y: Math.floor(j / 4) - 1.5,
	};
});
/** The reel chunk whose frame the viewer cannot serve: its point stays a dot. */
const REEL_BROKEN_FRAME = 5;
/** The reels' signed frames: the link names one chunk's frame. */
const signedReels = new Map<string, { chunk: number; exp: number }>();
/** The plain table's blob cells signed, by their row id. */
const signedCells = new Map<string, { row: number; exp: number }>();

/** A `size`-square PNG of one colour (`png.ts`). */
function solidPng(size: number, rgb: [number, number, number]): Uint8Array {
	return png(size, size, () => rgb);
}

const POINTS: Point[] = Array.from({ length: 60 }, (_, i) => {
	const chunk: Chunk = CHUNKS[i] ?? { doc: DOCS[i % DOCS.length]!, chunk_id: 100 + i };
	const cluster = i % 3;
	const angle = (i * 2.399) % (Math.PI * 2);
	const radius = 0.4 + ((i * 7) % 10) / 12;
	return {
		...chunk,
		cluster,
		x: [-3, 3, 0][cluster]! + Math.cos(angle) * radius,
		y: [-1, -1, 3][cluster]! + Math.sin(angle) * radius,
	};
});

/** The points a person's atlas answers with once a test asks for a `crowded` one: 480 in twenty clusters on a grid of
 *  five by four, enough for a map to draw where they crowd and for its legend to be looked through. */
const CROWDED = 'crowded';
const CROWDED_POINTS: Point[] = Array.from({ length: 480 }, (_, i) => {
	const cluster = i % 20;
	const reach = 0.1 + Math.floor(i / 20) / 24;
	return {
		doc: DOCS[i % DOCS.length]!,
		chunk_id: 1000 + i,
		cluster,
		x: (cluster % 5) * 3 + Math.cos(i * 2.399) * reach,
		y: Math.floor(cluster / 5) * 3 + Math.sin(i * 2.399) * reach,
	};
});

/** The points a person's atlas answers with once a test asks for a `topical` one: 720 in two broad topics far apart, each
 *  of three finer ones side by side, the middle one the densest, a tenth of them about nothing said (an empty one, as the viewer sends a null) between (the last of those by a rope, the eleventh point), and two strays far from all. */
const TOPICAL = 'topical';
/** The finest topic whose name is longer than a map has room for. */
const TOPICAL_LONG = 'Rye, and what the millers paid for it in a hard winter';
const TOPICAL_POINTS: Point[] = Array.from({ length: 720 }, (_, i) => {
	// Three of the first chunk's sixteen points trade topics with three of the next, so it alone holds more of the second
	// broad topic, and the whole more of the first.
	const place = i > 1 && i < 5 ? i + 4 : i > 25 && i < 29 ? i - 24 : i;
	const about = place % 10 === 9 ? null : [0, 1, 1, 1, 2, 3, 4, 4, 5][place % 10]!;
	const turn = i * 2.399;
	const reach = 0.9 * Math.sqrt(((i * 7) % 100) / 100);
	const [x, y] =
		i < 2
			? [i === 0 ? 400 : -400, 300]
			: about === null
				? i === 9
					? [0, 6]
					: i === 719
						? [-14.2 + Math.cos(23.99) * 0.753 + 0.1, Math.sin(23.99) * 0.753]
						: [Math.cos(turn) * 3, Math.sin(turn) * 3]
				: [
						(about < 3 ? -12 : 12) + ((about % 3) - 1) * 2.2 + Math.cos(turn) * reach,
						Math.sin(turn) * reach,
					];
	return {
		doc: DOCS[i % DOCS.length]!,
		chunk_id: 3000 + i,
		cluster: null,
		x,
		y,
		channels: {
			detail:
				about === null
					? ''
					: ['Ropes', 'Sails', 'Anchors', 'Wheat', 'Barley', TOPICAL_LONG][about]!,
			subject: about === null ? '' : about < 3 ? 'Shipping' : 'Farming',
			year: about === null ? '' : `${1700 + about * 2 + (i % 20 < 10 ? 0 : 1)}`,
		},
	};
});

/** Placed in metres of a national grid, as a map's points are: past what half a float holds. */
const MAP_POINTS: Point[] = Array.from({ length: 24 }, (_, i) => ({
	doc: DOCS[2]!,
	chunk_id: 200 + i,
	cluster: null,
	x: 674_000 + 1000 * Math.cos(i / 2) * (2 + (i % 3)),
	y: 6_580_000 + 1000 * Math.sin(i / 2) * (2 + (i % 3)),
}));

const pointsEtag = (dataset: string): string => `"points-${dataset.replace('$', '-')}-umap-v6"`;

/** Which other points than its dataset's a person's atlas was asked to answer with. */
function otherPoints(sub: string): string | null {
	const fault = faultOf(sub, '/api/atlas/points');
	return fault === CROWDED || fault === TOPICAL ? fault : null;
}

/** The most rows one of the stand-in's chunks holds: small, so a dataset's points are several chunks. */
const MOCK_CHUNK_ROWS = 16;
/** What the reels' manifest says each chunk weighs: past half the page's in-flight bytes, so it fetches one at a time. */
const REEL_CHUNK_BYTES = 5 * 1024 * 1024;

/** A chunk's id as the viewer's is (32 hex characters), here fixed by what it is a chunk of and its place. */
const chunkIdOf = (...parts: (string | number)[]): string =>
	createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 32);

/** `count` rows in spans of at most {@link MOCK_CHUNK_ROWS}, one fragment's. */
const spansOf = (count: number): { start: number; end: number }[] =>
	Array.from({ length: Math.ceil(count / MOCK_CHUNK_ROWS) }, (_, i) => ({
		start: i * MOCK_CHUNK_ROWS,
		end: Math.min((i + 1) * MOCK_CHUNK_ROWS, count),
	}));

/** Whether a chunk door was asked for one of the chunks `spans` lists, by its id, fragment and range. */
function spanAsked(
	url: URL,
	id: string,
	ids: (span: { start: number; end: number }, i: number) => string,
	spans: { start: number; end: number }[],
): { start: number; end: number } | null {
	const [start, end] = [Number(url.searchParams.get('start')), Number(url.searchParams.get('end'))];
	const at = spans.findIndex((span) => span.start === start && span.end === end);
	return at >= 0 && url.searchParams.get('fragment') === '0' && ids(spans[at]!, at) === id
		? spans[at]!
		: null;
}

/** How long the item of a point lasts, seconds: longer the later its cluster, so a selection differs from the whole. */
const durationOf = (point: Point, i: number): number =>
	20 + (point.cluster ?? 0) * 30 + ((i * 37) % 50);

/** Whether the viewer counts `column` of `dataset`'s map: one its description shows of an item, or how long it lasts, that
 *  the map's own table holds (`hit_columns` of the viewer's atlas doors). */
function shownOnMap(dataset: string | null, column: string): boolean {
	const { tables, declared } = DATASETS[dataset as keyof typeof DATASETS];
	const map = 'atlas' in declared ? declared.atlas[0]! : null;
	const held = Object.values(tables).find(({ name }) => name === map?.table);
	const metadata: readonly { field: string }[] =
		'display' in declared && 'metadata' in declared.display ? declared.display.metadata : [];
	return (
		[...metadata.map(({ field }) => field), 'duration'].includes(column) &&
		(held?.columns ?? []).some(({ name }) => name === column)
	);
}

/** How the points' durations are spread, as the viewer's `atlas_distribution` answers: over all of them in 32 steps, or
 *  over the ones `selected` in the steps the page was given. */
function durationsSpread(
	points: Point[],
	selected: { rowids: number[]; of: number; like: { edges: number[] } } | null,
) {
	const values = points.map(durationOf);
	const [low, high] = [Math.min(...values), Math.max(...values)];
	const edges =
		selected?.like.edges ?? Array.from({ length: 33 }, (_, i) => low + ((high - low) * i) / 32);
	const rows = selected === null ? values : selected.rowids.flatMap((id) => values[id] ?? []);
	const counts = edges
		.slice(1)
		.map(
			(to, i) =>
				rows.filter((v) => v >= edges[i]! && (v < to || (i === edges.length - 2 && v === to)))
					.length,
		);
	return {
		column: 'duration',
		kind: 'number',
		whole: false,
		edges,
		least: rows.length > 0 ? Math.min(...rows) : null,
		greatest: rows.length > 0 ? Math.max(...rows) : null,
		categories: [],
		counts,
		others: rows.length - counts.reduce((n, c) => n + c, 0),
		missing: 0,
		read: rows.length,
		rows: selected?.of ?? rows.length,
		gone: (selected?.rowids.length ?? rows.length) - rows.length,
		cut: selected !== null && selected.of > selected.rowids.length ? ['rows'] : [],
	};
}

/** The table version every stand-in space's manifest is planned at. */
const MOCK_POINTS_VERSION = versionAt(7);

/** What a sampled space's manifest says a page reads whole and holds in detail: one chunk of the stand-in's each, so
 *  the reels' thirty-two points are past it and the page holds one of their two chunks at a time. */
const SAMPLED_WHOLE = MOCK_CHUNK_ROWS;
/** How many points the stand-in's sample holds: thirteen of the reels' thirty-two, seven of them the first chunk's
 *  rows and six the second's, so which chunk the page holds is told by how many points it draws (22 or 23). */
const MOCK_SAMPLE_POINTS = 13;

/** The atlas's manifest of `dataset`'s points, as the viewer's `atlas_points_manifest` writes it: past what a page
 *  reads whole where `sampled`. */
function pointsManifest(dataset: string, sampled: boolean): Uint8Array {
	const points = pointsOf(dataset);
	const rows = spansOf(points.length).map((span, i) => {
		const part = points.slice(span.start, span.end);
		return {
			id: chunkIdOf(dataset, 'umap', i),
			fragment: 0,
			start: span.start,
			end: span.end,
			rows: part.length,
			group: 'atlas:umap',
			bytes: dataset === REELS ? REEL_CHUNK_BYTES : pointsStream(part, span.start).byteLength,
			// A sampled space stands for a table with no zone map: the viewer bounds none of its chunks, and each says its box
			// when it arrives.
			...(sampled
				? { min_x: null, min_y: null, max_x: null, max_y: null }
				: {
						min_x: Math.min(...part.map((p) => p.x)),
						min_y: Math.min(...part.map((p) => p.y)),
						max_x: Math.max(...part.map((p) => p.x)),
						max_y: Math.max(...part.map((p) => p.y)),
					}),
		};
	});
	const u32 = new Uint32();
	const f32 = new Float32();
	return answerBytes(
		tableOf(rows, {
			types: {
				fragment: u32,
				start: u32,
				end: u32,
				rows: u32,
				bytes: u32,
				min_x: f32,
				min_y: f32,
				max_x: f32,
				max_y: f32,
			},
			metadata: {
				space: 'umap',
				version: MOCK_POINTS_VERSION,
				count: String(points.length),
				whole: String(sampled ? SAMPLED_WHOLE : 1_048_576),
				detail: String(sampled ? SAMPLED_WHOLE : 131_072),
			},
		}),
	);
}

/** The sample of `dataset`'s points, as the viewer's `atlas_points_sample` writes it: those at evenly spaced positions,
 *  each with its fragment and offset, and the rows it was drawn from. */
function pointsSample(dataset: string): Uint8Array {
	const points = pointsOf(dataset);
	const at = Array.from({ length: MOCK_SAMPLE_POINTS }, (_, i) =>
		Math.floor((i * points.length) / MOCK_SAMPLE_POINTS),
	);
	return pointsStream(
		at.map((i) => points[i]!),
		0,
		at,
		points.length,
	);
}

/** One axis of the points as the viewer writes it: float16, or float32 where that could not hold its values. */
const axisOf = (values: number[]) =>
	values.some((value) => Math.abs(value) > 65_504)
		? vectorFromArray(values, new Float32())
		: vectorFromArray(values, new Float16());

/** The points as the viewer's `encode_points` writes a chunk of them: `x`/`y` (`axisOf`), each non-doc key field as `key:<field>`, the
 *  stable `rowid` (`first` the first's, or each `sampled` position's), the `doc` dictionary and, where the space groups
 *  them, the `cluster` codes, with `count`, `space`, `docFiles` and the box they lie in (`min_x` … `max_y`); a sample's
 *  points carry their `fragment` and `offset`, and it says its `rows` and how many of them `each` stands for. */
function pointsStream(points: Point[], first = 0, sampled?: number[], rows?: number): Uint8Array {
	const table = new Table({
		x: axisOf(points.map((p) => p.x)),
		y: axisOf(points.map((p) => p.y)),
		'key:chunk_id': vectorFromArray(
			points.map((p) => p.chunk_id),
			new Int32(),
		),
		rowid: vectorFromArray(
			points.map((_, i) => BigInt(sampled ? sampled[i]! : first + i)),
			new Int64(),
		),
		doc: vectorFromArray(
			points.map((p) => p.doc.doc_id),
			new Dictionary(new Utf8(), new Int32()),
		),
		...(points.some((p) => p.cluster !== null)
			? {
					cluster: vectorFromArray(
						points.map((p) => p.cluster),
						new Int32(),
					),
				}
			: {}),
		...Object.fromEntries(
			Object.keys(points[0]?.channels ?? {}).map((name) => [
				`channel:${name}`,
				vectorFromArray(
					points.map((p) => p.channels![name]!),
					new Dictionary(new Utf8(), new Int32()),
				),
			]),
		),
		...(sampled
			? {
					fragment: vectorFromArray(
						sampled.map(() => 0),
						new Uint32(),
					),
					offset: vectorFromArray(sampled, new Uint32()),
				}
			: {}),
	});
	if (rows !== undefined) {
		table.schema.metadata.set('rows', String(rows));
		table.schema.metadata.set('each', String(rows / points.length));
	}
	if (points.length > 0) {
		const box = {
			min_x: Math.min(...points.map((p) => p.x)),
			min_y: Math.min(...points.map((p) => p.y)),
			max_x: Math.max(...points.map((p) => p.x)),
			max_y: Math.max(...points.map((p) => p.y)),
		};
		for (const [key, value] of Object.entries(box)) table.schema.metadata.set(key, String(value));
	}
	const docs = table.getChild('doc')?.data[0]?.dictionary?.toArray() as string[] | undefined;
	table.schema.metadata.set('count', String(points.length));
	table.schema.metadata.set('space', 'umap');
	table.schema.metadata.set(
		'docFiles',
		JSON.stringify((docs ?? []).map((id) => DOCS.find((d) => d.doc_id === id)?.title ?? id)),
	);
	return tableToIPC(table, 'stream');
}

// ── the knowledge graph and the topics ──────────────────────────────────────────────────────────

const ENTITIES: Entity[] = [
	{
		id: 'Entity:a000000000000001',
		name: 'The harbour master',
		type: 'PERSON',
		mentions: 3,
		videos: 2,
	},
	{ id: 'Entity:a000000000000002', name: 'The harbour', type: 'GEO', mentions: 4, videos: 2 },
	{ id: 'Entity:a000000000000003', name: 'The harvest', type: 'EVENT', mentions: 1, videos: 1 },
	{ id: 'Entity:a000000000000004', name: 'The fleet', type: 'ORG', mentions: 2, videos: 1 },
	{ id: 'Entity:a000000000000005', name: 'Soundings', type: 'CONCEPT', mentions: 1, videos: 1 },
	// Related to nothing, and mentioned in no row.
	{ id: 'Entity:a000000000000006', name: 'Winter', type: 'EVENT', mentions: 0, videos: 0 },
];
const EDGES: Edge[] = [
	{
		source: 'Entity:a000000000000001',
		target: 'Entity:a000000000000002',
		description: 'works at',
		type: 'WORKS_AT',
		weight: 3,
	},
	{
		source: 'Entity:a000000000000004',
		target: 'Entity:a000000000000002',
		description: 'came into',
		type: 'CAME_INTO',
		weight: 1,
	},
	{
		source: 'Entity:a000000000000005',
		target: 'Entity:a000000000000002',
		description: 'taken along',
		type: 'TAKEN_ALONG',
		weight: 1,
	},
	{
		source: 'Entity:a000000000000003',
		target: 'Entity:a000000000000001',
		description: 'counted by',
		type: 'COUNTED_BY',
		weight: 1,
	},
];

const MAP_ENTITIES: Entity[] = [
	{ id: 'Place:1', name: 'The coast', type: 'Place', mentions: 2, videos: 1 },
	{ id: 'Building:1', name: 'The lighthouse', type: 'Building', mentions: 1, videos: 1 },
];
const MAP_EDGES: Edge[] = [
	{
		source: 'Building:1',
		target: 'Place:1',
		description: 'stands on',
		type: 'STANDS_ON',
		weight: 1,
	},
];

/** The node an id names: its own, or its key alone where one node holds it, as links written before node types did. */
const nodeNamed = ({ entities }: Pick<Graph, 'entities'>, id: string): Entity | undefined => {
	const held = entities.filter((e) => e.id === id || e.id.slice(e.id.indexOf(':') + 1) === id);
	return held.length === 1 ? held[0] : undefined;
};

/** A dataset's knowledge graph, and the crowd's from a door told so. */
const graphOf = (dataset: string | null, fault?: string | null): Graph & { passages: string } =>
	fault === CROWDED
		? { ...CROWD, passages: 'Chunk' }
		: dataset === 'lake~acme$maps'
			? { entities: MAP_ENTITIES, edges: MAP_EDGES, passages: 'Sheet' }
			: { entities: ENTITIES, edges: EDGES, passages: 'Chunk' };

const TOPICS = {
	name: 'All topics',
	children: [
		{
			name: 'Collections',
			children: [
				{ name: 'Letters', value: 3 },
				{ name: 'Maps', value: 1 },
			],
		},
		{ name: 'unclustered', value: 1 },
	],
};

/** Who asked a door to fail or to have nothing built, by person and path. The path `*` is every door of the person's:
 *  a session a service no longer believes is refused at each of its doors, never at one alone. */
/** The tables a person wrote again (`POST /__write`): the version each is at now, by dataset and table. A person's
 *  writes are theirs alone, so the specs that run beside each other read the tables as the mock declares them. */
const written = new Map<string, Map<string, TableAt>>();
/** The versions a person's cleanup removed (`POST /__cleanup`): each table's first version still held. */
const cleaned = new Map<string, Map<string, number>>();
/** How often a person made a table again under its name (`POST /__write` with `made`). */
const remade = new Map<string, Map<string, number>>();

/** The versions a read names (`at=<table>@<version>@<commit time>`, each once), by table; none where it names none. */
function versionsNamed(url: URL): Map<string, TableAt> {
	return new Map(
		url.searchParams.getAll('at').map((at) => {
			const [table = '', version = '', committed_at = ''] = at.split('@');
			return [table, { version: Number(version), committed_at }] as const;
		}),
	);
}

/** The version of `table` a read of `dataset` by `sub` reads: the one it names, else the latest `sub`'s writes left. */
function versionRead(
	sub: string,
	dataset: string,
	url: URL,
	table: string,
	declared: number,
): number {
	return (
		versionsNamed(url).get(table)?.version ??
		written.get(sub)?.get(tableKey(dataset, table))?.version ??
		declared
	);
}

/** A letter the letters' documents hold from the version a person's write of them made on. */
const WRITTEN_LETTER = {
	doc_id: 'letter-004',
	title: 'A letter written since',
	collection: 'Letters',
	mime: 'image/svg+xml',
};

/** The people whose datasets the viewer holds open for no check (`POST /__unheld`): each check answers `held` false. */
const unheld = new Set<string>();
const tableKey = (dataset: string, table: string): string => `${dataset}\u0000${table}`;

/** `tables` (a dataset's tables as its facts name them) at the versions `sub`'s writes left them. */
function asWritten<T extends TableAt>(
	sub: string,
	dataset: string,
	tables: Record<string, T>,
): Record<string, T> {
	const mine = written.get(sub);
	if (mine === undefined) return tables;
	return Object.fromEntries(
		Object.entries(tables).map(([name, info]) => [
			name,
			{ ...info, ...mine.get(tableKey(dataset, name)) },
		]),
	);
}

/** The one tag every mock table has, on its first version. */
const FIRST_TAG = 'first-delivery';

/** `dataset`'s tables as they were when the version `asof` names was written (`viewer.services.history`), or the 410 of
 *  one gone: a mock version is a minute after the one before it, in every table alike. */
function asOf<T extends TableAt>(
	sub: string,
	dataset: string,
	tables: Record<string, T>,
	asof: string,
) {
	const [table = '', named = ''] = asof.split('@');
	const tag = asof.split('@').length === 2 ? named : null;
	const version = tag === null ? Number(named) : 1;
	const below = cleaned.get(sub)?.get(tableKey(dataset, table)) ?? 1;
	if (version < below || (tag !== null && tag !== FIRST_TAG))
		return {
			gone: {
				type: 'about:blank#version-gone',
				title: 'Gone',
				status: 410,
				detail: `table '${table}' holds no ${asof} any more`,
				table,
				...(tag === null ? { version } : { tag }),
			},
		};
	const latest = asWritten(sub, dataset, tables);
	return {
		tables: Object.fromEntries(
			Object.entries(latest).map(([name, info]) => [
				name,
				{ ...info, ...tableAt(Math.min(info.version, version)) },
			]),
		),
		as_of: { table, ...tableAt(version), tag, unmatched: {} },
	};
}

/** The versions a person's open of a dataset holds its tables at, by person (and replica, `replicaOf`) and dataset:
 *  set when they first read it there and when a read asks for the latest (`?latest=true`). */
const opened = new Map<string, Map<string, Record<string, TableAt>>>();
/** The versions each person's first read of each dataset opened it at, which a second replica holds (`__replica`). */
const firstOpened = new Map<string, Map<string, Record<string, TableAt>>>();
/** The people whose reads a second viewer replica answers (`POST /__replica`): one that holds their opens at the versions
 *  their first read of each dataset opened it at, as a replica that served them earlier and never since. */
const onSecondReplica = new Set<string>();
const replicaOf = (sub: string): string => `${sub}\u0000${onSecondReplica.has(sub) ? 'b' : 'a'}`;

/** `tables` as `sub`'s read of `dataset` answers them: at the versions the answering replica's open holds, as the
 *  viewer answers a read that does not ask for the latest; a dataset it holds no open of (none read yet, or under
 *  `__unheld`), and any read with `latest`, opens it at the versions `sub`'s writes left. */
function heldTables<T extends TableAt>(
	sub: string,
	dataset: string,
	tables: Record<string, T>,
	latest: boolean,
): Record<string, T> {
	const mine = opened.get(replicaOf(sub)) ?? new Map<string, Record<string, TableAt>>();
	opened.set(replicaOf(sub), mine);
	const held = mine.get(dataset);
	if (held === undefined || latest || unheld.has(sub)) {
		const now = asWritten(sub, dataset, tables);
		const versions = Object.fromEntries(
			Object.entries(now).map(([name, { version, committed_at }]) => [
				name,
				{ version, committed_at },
			]),
		);
		mine.set(dataset, versions);
		const first = firstOpened.get(sub) ?? new Map<string, Record<string, TableAt>>();
		if (!first.has(dataset)) first.set(dataset, versions);
		firstOpened.set(sub, first);
		return now;
	}
	return Object.fromEntries(
		Object.entries(tables).map(([name, info]) => [name, { ...info, ...held[name] }]),
	);
}

const faults = new Map<string, Map<string, Fault>>();
const faultOf = (sub: string, path: string): Fault | undefined =>
	faults.get(sub)?.get(path) ?? faults.get(sub)?.get('*');

/** A chunk row's columns with the chunks table's own types, a score as Lance computes it (`float32`). */
const CHUNK_TYPES: Record<string, DataType> = {
	doc_id: new Utf8(),
	chunk_id: new Int64(),
	title: new Utf8(),
	caption: new Utf8(),
	text: new Utf8(),
	collection: new Utf8(),
	_score: new Float32(),
	_distance: new Float32(),
};

/** Chunk rows as one Arrow stream, their `chunk_id` a 64-bit integer as the table holds it. */
function chunkTable(
	rows: readonly (Omit<ReturnType<typeof chunkRow>, 'caption'> & { caption?: string })[],
	metadata: Record<string, string> = {},
): Table {
	return tableOf(
		rows.map((r) => ({ ...r, chunk_id: BigInt(r.chunk_id) })),
		{ types: CHUNK_TYPES, metadata },
	);
}

/** Each document's rows in order, as its parts are listed: a letter's or a map's pages, a memo's lines. */
const PARTED: readonly {
	id: string;
	rows: readonly Record<string, unknown>[];
	types: Record<string, DataType>;
}[] = [
	...DOCS.map((doc) => ({
		id: doc.doc_id,
		rows: CHUNKS.filter((c) => c.doc === doc)
			.map((c) => chunkRow(c))
			// What the door answers of a part: its keys beside the document's, and its text.
			.map(({ chunk_id, text }) => ({ chunk_id: BigInt(chunk_id), text })),
		types: CHUNK_TYPES,
	})),
	...[...Map.groupBy(MEMOS, (memo) => memo.memo_id)].map(([id, rows]) => ({
		id,
		rows: rows.map(({ line, text }) => ({ line, text })),
		types: { line: new Int32() },
	})),
];

/** A chunk's row in full, as the viewer's row door answers it by its key: every column with its type, the ones no hit
 *  carries among them (a vector, and a transcriber nobody named), and its picture as its size. */
function chunkInFull(dataset: string, chunk: Chunk, version: number): Uint8Array {
	const { doc_id, chunk_id, title, caption, text } = chunkRow(chunk);
	const rowid = CHUNKS.indexOf(chunk);
	const columns = [
		column('doc_id', 'string', 'text'),
		column('chunk_id', 'int64', 'integer'),
		column('title', 'string', 'text'),
		column('caption', 'string', 'text'),
		column('text', 'string', 'text'),
		column('transcriber', 'string', 'text'),
		column('embedding', 'fixed_size_list<item: float>[8]', 'vector', { dim: 8 }),
	];
	const cells = {
		doc_id,
		chunk_id: BigInt(chunk_id),
		title,
		caption,
		text,
		transcriber: null,
		embedding: [rowid, 0.5, 0.25, 0, 0, 0, 0, 0],
	};
	return rowInFull(
		{ table: 'chunks', qualified: `${dataset}$chunks`, ...tableAt(version) },
		rowid,
		cells,
		columns,
		{
			chunk_id: new Int64(),
			transcriber: new Utf8(),
			embedding: new FixedSizeList(8, new Field('item', new Float32(), true)),
		},
	);
}

/** One row in full as the viewer's row doors answer it: `_rowid`, its cells with `types`, and `page` naming its table. */
function rowInFull(
	at: { table: string; qualified: string; version: number; committed_at: string },
	rowid: number,
	cells: Record<string, unknown>,
	columns: ReturnType<typeof column>[],
	types: Record<string, DataType>,
	media: Record<string, string> = {},
): Uint8Array {
	const page = { ...at, columns, total: 1, offset: 0, limit: 1, unread: [] };
	return answerBytes(
		tableOf([{ _rowid: BigInt(rowid), ...cells }], {
			types: { _rowid: new Uint64(), ...types },
			metadata: { page: JSON.stringify(page), media: JSON.stringify(media) },
		}),
	);
}

/** Search hits: the chunk rows without their caption, which the search's projection leaves out. */
function searchStream(hits: Chunk[], found: { dataset: string } | null = null): Uint8Array {
	return answerBytes(
		chunkTable(
			hits.map((hit, i) => {
				const { caption: _caption, ...row } = chunkRow(hit, 1 / (i + 1));
				// Either service names on each hit the declared SEARCH its row is of, never a table; the search service its
				// dataset too.
				return { ...row, _table: 'default', ...(found ? { _dataset: found.dataset } : {}) };
			}),
		),
	);
}

const arrow = (bytes: Uint8Array, headers: Record<string, string> = {}): Response =>
	new Response(new Blob([new Uint8Array(bytes)]), {
		headers: { 'content-type': 'application/vnd.apache.arrow.stream', ...headers },
	});

/** A service whose every answer says what it read, as the viewer's and search's do (`read-summary.ts`). */
const serving = ({
	port,
	fetch,
}: {
	port: number;
	fetch: (req: Request) => Promise<Response>;
}): unknown => Bun.serve({ port, fetch: async (req) => saying(req, await fetch(req)) });

/** A recorded answer served as the kind it was recorded as: an Arrow stream, or JSON. */
const recordedAnswer = (answer: Recorded): Response =>
	'arrow' in answer
		? arrow(Uint8Array.from(Buffer.from(answer.arrow, 'base64')))
		: 'json' in answer
			? json(answer.json)
			: json({ detail: 'the media is served by its signed link' }, 404);

/** A closed text column's type, as the services answer one: 32-bit codes into a dictionary of text. */
const CLOSED_TEXT = (): DataType => new Dictionary(new Utf8(), new Int32());

/** Where a page of a listing stands, as the viewer's `page` metadata says it. */
const listingPage = (total: number, page: number, size: number) => {
	const pages = Math.max(1, Math.ceil(total / size));
	return { total, page, page_size: size, pages, has_next: page < pages, has_prev: page > 1 };
};

/** The refusal of a read of `dataset` by `sub` naming a version that person's cleanup removed (`__cleanup`), as the
 *  viewer and search answer it; none where it names none. */
function goneOf(sub: string, dataset: string, url: URL): Response | null {
	for (const [table, { version, committed_at }] of versionsNamed(url)) {
		const below = cleaned.get(sub)?.get(tableKey(dataset, table));
		const made = remade.get(sub)?.get(tableKey(dataset, table)) ?? 0;
		const another = made > 0 && committed_at !== tableAt(version, made).committed_at;
		if (another || (below !== undefined && version < below)) {
			return new Response(
				JSON.stringify({
					type: 'about:blank#version-gone',
					title: 'Gone',
					status: 410,
					detail: `table '${table}' holds no version ${version} any more: ${another ? 'the table was made again' : 'cleanup removed it'}. Refresh reads the dataset at its latest versions`,
					table,
					version,
				}),
				// As the viewer's: no problem answer is kept by a browser (`workbench.middleware.ProblemNoStoreMiddleware`).
				{
					status: 410,
					headers: {
						'content-type': 'application/problem+json',
						'cache-control': 'private, no-store',
					},
				},
			);
		}
	}
	return null;
}

// ── the viewer ─────────────────────────────────────────────────────────────────────────────────

serving({
	port: MOCK_VIEWER_PORT,
	async fetch(req) {
		const url = new URL(req.url);
		if (url.pathname === '/__calls')
			return json(ledger.get(url.searchParams.get('sub') ?? '') ?? []);
		if (url.pathname === '/__write' && req.method === 'POST') {
			// A table written again behind the page's back: its next version, for this person's reads alone.
			const sub = url.searchParams.get('sub') ?? '';
			const key = tableKey(
				url.searchParams.get('dataset') ?? '',
				url.searchParams.get('table') ?? '',
			);
			const mine = written.get(sub) ?? new Map<string, TableAt>();
			const made = Number(url.searchParams.get('made') ?? 0);
			mine.set(key, tableAt(Number(url.searchParams.get('version')), made));
			written.set(sub, mine);
			remade.set(sub, (remade.get(sub) ?? new Map<string, number>()).set(key, made));
			return json({ ok: true });
		}
		if (url.pathname === '/__cleanup' && req.method === 'POST') {
			const sub = url.searchParams.get('sub') ?? '';
			const mine = cleaned.get(sub) ?? new Map<string, number>();
			mine.set(
				tableKey(url.searchParams.get('dataset') ?? '', url.searchParams.get('table') ?? ''),
				Number(url.searchParams.get('below')),
			);
			cleaned.set(sub, mine);
			return json({ ok: true });
		}
		if (url.pathname === '/__replica' && req.method === 'POST') {
			// A second viewer replica answers this person's reads from now on, holding their opens as their first reads did.
			const sub = url.searchParams.get('sub') ?? '';
			onSecondReplica.add(sub);
			opened.set(replicaOf(sub), new Map(firstOpened.get(sub) ?? []));
			return json({ ok: true });
		}
		if (url.pathname === '/__unheld' && req.method === 'POST') {
			// The viewer replica that answers no longer holds this person's datasets open: a check answers `held` false.
			const sub = url.searchParams.get('sub') ?? '';
			if (url.searchParams.get('on') === '0') unheld.delete(sub);
			else unheld.add(sub);
			return json({ ok: true });
		}
		if (url.pathname === '/__fault' && req.method === 'POST') {
			const sub = url.searchParams.get('sub') ?? '';
			const path = url.searchParams.get('path') ?? '';
			const kind = url.searchParams.get('kind');
			const held = faults.get(sub) ?? new Map<string, Fault>();
			if (kind === 'clear') held.delete(path);
			else held.set(path, isFault(kind) ? kind : 'fail');
			faults.set(sub, held);
			return json({ ok: true });
		}
		if (url.pathname === '/__reclaim' && req.method === 'POST') {
			// One call may name several items: a bulk action, which tells the live streams one change per item at once.
			const sub = url.searchParams.get('sub') ?? '';
			const done = await announcing(sub, async () =>
				url.searchParams
					.getAll('task')
					.map((task) => reclaimElsewhere(sub, task))
					.every(Boolean),
			);
			return json({ ok: done }, done ? 200 : 409);
		}
		if (url.pathname === '/__taken' && req.method === 'POST') {
			const sub = url.searchParams.get('sub') ?? '';
			const done = await announcing(sub, async () =>
				takenElsewhere(sub, url.searchParams.get('task') ?? ''),
			);
			return json({ ok: done }, done ? 200 : 409);
		}
		if (url.pathname === '/__work' && req.method === 'POST') {
			const change = url.searchParams.get('change');
			const sub = url.searchParams.get('sub') ?? '';
			const make = async (): Promise<boolean> =>
				isWorkElsewhere(change) &&
				changeWorkElsewhere(sub, url.searchParams.get('task') ?? '', change);
			// `told=1` is another person's save, which the live streams of the world are told of; without it the change
			// is one nobody was told of.
			const done =
				url.searchParams.get('told') === '1' ? await announcing(sub, make) : await make();
			return json({ ok: done }, done ? 200 : 409);
		}
		if (url.pathname === '/__join' && req.method === 'POST') {
			const done = joinWorld(url.searchParams.get('sub') ?? '', url.searchParams.get('of') ?? '');
			return json({ ok: done }, done ? 200 : 409);
		}
		if (url.pathname === '/__live-cut' && req.method === 'POST')
			return json({ cut: cutLive(url.searchParams.get('sub') ?? '') });
		if (url.pathname === '/__move' && req.method === 'POST') {
			const to = url.searchParams.get('to');
			const done =
				(to === 'changes_requested' || to === 'unassigned') &&
				moveElsewhere(url.searchParams.get('sub') ?? '', url.searchParams.get('task') ?? '', to);
			return json({ ok: done }, done ? 200 : 409);
		}
		if (url.pathname === '/__reread' && req.method === 'POST') {
			const sub = url.searchParams.get('sub') ?? '';
			publish(keySetOf(url.searchParams.get('service') ?? '', sub), await issuerKeys(sub));
			return json({ ok: true });
		}
		if (url.pathname === '/__keysets') {
			const sub = url.searchParams.get('sub') ?? '';
			return json(
				Object.fromEntries(
					['viewer', 'search', 'annotator'].map((service) => {
						const { forced, waited, unavailable } = keySetOf(service, sub);
						return [service, { forced, waited, unavailable }];
					}),
				),
			);
		}
		if (url.pathname === '/__lakehouse')
			return json(lakehouseCallsOf(url.searchParams.get('sub') ?? ''));
		if (url.pathname === '/__ttl' && req.method === 'POST') {
			ttl.set(url.searchParams.get('sub') ?? '', Number(url.searchParams.get('seconds') ?? 300));
			return json({ ok: true });
		}

		// The signed link: no token, its own permission.
		const link = /^\/api\/signed-media\/([\w-]+)$/.exec(url.pathname);
		const timedLink = link ? signedTimed.get(link[1] ?? '') : undefined;
		if (link && req.method === 'GET' && timedLink) {
			// The media's bytes, in the ranges the element asks for, as the viewer serves a cell.
			const media = TIMED_MEDIA[timedLink.doc]?.();
			if (!media) return json({ detail: 'no such media' }, 404);
			const range = /bytes=(\d+)-(\d*)/.exec(req.headers.get('range') ?? '');
			const headers = {
				'content-type': media.type,
				'accept-ranges': 'bytes',
				'cache-control': 'no-store',
			};
			if (!range) return new Response(Buffer.from(media.body), { headers });
			const from = Number(range[1]);
			const to = range[2]
				? Math.min(Number(range[2]), media.body.length - 1)
				: media.body.length - 1;
			return new Response(Buffer.from(media.body.subarray(from, to + 1)), {
				status: 206,
				headers: { ...headers, 'content-range': `bytes ${from}-${to}/${media.body.length}` },
			});
		}
		const cellLink = link ? signedCells.get(link[1] ?? '') : undefined;
		if (link && req.method === 'GET' && cellLink) {
			const [body, type] =
				cellLink.row === 3
					? [toneWav(1), 'audio/wav']
					: [solidPng(8, [40 * cellLink.row, 160, 90]), 'image/png'];
			return new Response(Buffer.from(body), {
				headers: { 'content-type': type, 'cache-control': 'private, max-age=300, immutable' },
			});
		}
		const reelLink = link ? signedReels.get(link[1] ?? '') : undefined;
		if (link && req.method === 'GET' && reelLink) {
			if (reelLink.chunk === REEL_BROKEN_FRAME) return json({ detail: 'media not available' }, 404);
			const hue = (reelLink.chunk * 47) % 256;
			return new Response(Buffer.from(solidPng(16, [hue, 255 - hue, 128])), {
				headers: {
					'content-type': 'image/png',
					'content-security-policy': "sandbox; default-src 'none'",
					'x-content-type-options': 'nosniff',
					'cache-control': 'private, max-age=300, immutable',
				},
			});
		}
		if (link && req.method === 'GET') {
			const held = signed.get(link[1] ?? '');
			if (!held) return json({ detail: 'the media URL is not this viewer’s signature' }, 403);
			if (Date.now() / 1000 > held.exp) return json({ detail: 'the media URL expired' }, 403);
			return new Response(picture(held.doc, held.role, held.chunk), {
				headers: {
					'content-type': 'image/svg+xml',
					'content-security-policy': "sandbox; default-src 'none'",
					'x-content-type-options': 'nosniff',
					'cache-control': 'public, max-age=300, immutable',
				},
			});
		}

		const who = await authenticate('viewer', req, url);
		if (who instanceof Response) return who;
		const ok = (status: number): void =>
			record(who.sub, {
				service: 'viewer',
				method: req.method,
				path: url.pathname,
				query: url.search,
				status,
			});

		if (url.pathname === '/api/datasets' && req.method === 'GET') {
			// Who signs in picks the answer: `Nobody` is shown no dataset, `Broken` meets a viewer that fails.
			if (who.name === 'Broken') {
				ok(503);
				return json({ detail: 'the catalog did not answer' }, 503);
			}
			if (!(await readAsPerson(who, who.token, who.host))) {
				ok(403);
				return json({ detail: 'the lakehouse refused the read' }, 403);
			}
			ok(200);
			const lake = {
				name: 'lake',
				kind: 'sjobod',
				title: 'The lakehouse',
				unlisted: [],
				truncated: false,
				unanswered: null,
			};
			if (who.name === 'Nobody') return json({ sources: [{ ...lake, datasets: [] }] });
			// The viewer's listing opens no dataset: the lakehouse's come as a fresh viewer lists them, with only
			// their tables' names (each card reads its facts at the dataset's door), and the archive's as one the
			// reader already opened, with its facts.
			const stamped = Object.entries(DATASETS).map(([id, d]) => ({
				id,
				source: 'lake',
				tables: Object.keys(d.tables),
				read_only: null,
				facts: null,
				unopenable: null,
			}));
			const unopenable = Object.entries(UNOPENABLE).map(([id, d]) => ({
				id,
				source: 'lake',
				tables: d.tables,
				read_only: null,
				facts: null,
				unopenable: d.listed,
			}));
			const plainSummary = {
				id: PLAIN_ID,
				source: 'archive',
				tables: [PLAIN_TABLE, 'drafts'],
				read_only: READ_ONLY,
				facts: {
					stamped: false,
					tables: {
						[PLAIN_TABLE]: {
							row_count: PLAIN_ROWS.length,
							version: 3,
							n_columns: PLAIN_COLUMNS.length,
						},
					},
					capabilities: [],
					problem: null,
					unreadable: { drafts: NOT_WRITTEN },
					published_labels: false,
					shown: null,
				},
				unopenable: null,
			};
			const films = {
				id: FILMS_ID,
				source: 'lake',
				tables: Object.keys(FILMS_TABLES),
				read_only: null,
				facts: null,
				unopenable: null,
			};
			return json({
				sources: [
					{ ...lake, datasets: [...stamped, films, ...unopenable] },
					{
						name: 'archive',
						kind: 'namespace',
						title: 'Field archive',
						datasets: [plainSummary],
						unlisted: [
							{ id: 'archive~sealed', reason: 'catalog denied the request: no read on sealed' },
						],
						truncated: false,
						unanswered: null,
					},
				],
			});
		}
		const history = /^\/api\/datasets\/([^/]+)\/history$/.exec(url.pathname);
		if (history && req.method === 'GET') {
			const id = decodeURIComponent(history[1] ?? '');
			const table = url.searchParams.get('table') ?? '';
			const kept = id === PLAIN_ID ? PLAIN_FACTS.tables : isDataset(id) ? DATASETS[id].tables : {};
			const latest = asWritten<TableAt>(who.sub, id, kept)[table];
			if (latest === undefined) {
				ok(404);
				return json({ detail: `dataset ${id} holds no table ${table}` }, 404);
			}
			ok(200);
			// A page of two, newest first: each version of a row more than the one before it, the first by nobody recorded.
			const from = Number(url.searchParams.get('page') ?? latest.version + 1) - 1;
			const listed = [from, from - 1].filter((n) => n >= 1);
			return json({
				table,
				versions: listed.map((n) => ({
					...tableAt(n),
					rows: n,
					gained: n === 1 ? null : 1,
					operation: n === 1 ? 'Overwrite' : 'Append',
					indexes: null,
					author: n === 1 ? null : 'dex~loader',
					run_id: null,
					job: n === 1 ? null : 'nightly',
				})),
				unreadable: [],
				next_page: from > 2 ? String(from - 1) : null,
				tags: [{ name: FIRST_TAG, version: 1 }],
				tags_cut: 0,
				provenance: id === PLAIN_ID ? 'not_kept' : 'recorded',
			});
		}
		const versions = /^\/api\/datasets\/([^/]+)\/versions$/.exec(url.pathname);
		if (versions && req.method === 'GET') {
			// Each table at its latest version, as the viewer's door answers it: the tables of the facts this person reads.
			const id = decodeURIComponent(versions[1] ?? '');
			const recorded = SEEDED.get(
				seededKey(`/api/datasets/${encodeURIComponent(id)}`, new URLSearchParams()),
			);
			const tables: Record<string, TableAt> | null =
				id === PLAIN_ID
					? asWritten(who.sub, id, PLAIN_FACTS.tables)
					: id === FILMS_ID
						? asWritten(who.sub, id, FILMS_TABLES)
						: isDataset(id)
							? asWritten(who.sub, id, DATASETS[id].tables)
							: recorded && 'json' in recorded
								? (recorded.json as { tables: Record<string, TableAt> }).tables
								: null;
			if (tables === null) {
				ok(404);
				return json({ detail: `unknown dataset ${id}` }, 404);
			}
			ok(200);
			if (unheld.has(who.sub))
				return json({ tables: {}, unchecked: {}, held: false }, 200, {
					'cache-control': 'no-store',
				});
			return json(
				{
					tables: Object.fromEntries(
						Object.entries(tables).map(([n, { version, committed_at }]) => [
							n,
							{ version, committed_at },
						]),
					),
					unchecked: {},
					held: true,
				},
				200,
				{ 'cache-control': 'no-store' },
			);
		}
		const published = req.method === 'GET' ? publishedLabels(url) : null;
		if (published) {
			ok(published.status);
			return published;
		}
		const seeded =
			req.method === 'GET' ? SEEDED.get(seededKey(url.pathname, url.searchParams)) : undefined;
		if (seeded) {
			ok(200);
			if ('bytes' in seeded) return json({ detail: 'the media is served by its signed link' }, 404);
			return recordedAnswer(seeded);
		}
		if (
			req.method === 'GET' &&
			SEEDED_DATASETS.some((id) =>
				url.pathname.startsWith(`/api/datasets/${encodeURIComponent(id)}`),
			)
		) {
			// A read of the demo's plain tables the recording does not hold: the spec asks what the viewer was never asked.
			ok(404);
			return json({ detail: `not recorded: ${url.pathname}${url.search}` }, 404);
		}
		const summary = /^\/api\/datasets\/([^/]+)\/summary$/.exec(url.pathname);
		if (summary && req.method === 'GET') {
			const id = decodeURIComponent(summary[1] ?? '');
			if (id === FILMS_ID) {
				ok(200);
				const facts = filmsFacts(who.sub, url);
				return json({
					facts: {
						stamped: facts.stamped,
						tables: Object.fromEntries(
							Object.entries(FILMS_TABLES).map(([name, t]) => [
								name,
								{ row_count: t.row_count, version: t.version, n_columns: t.columns.length },
							]),
						),
						capabilities: facts.capabilities,
						problem: null,
						unreadable: {},
						published_labels: false,
						shown: facts.stamped ? { kind: 'video', pictures_by: null, atlas: false } : null,
					},
					unopenable: null,
				});
			}
			const cannot = UNOPENABLE[id];
			if (cannot) {
				ok(200);
				return json({ facts: null, unopenable: cannot.reason });
			}
			if (!isDataset(id)) {
				ok(404);
				return json({ detail: `unknown dataset ${id}` }, 404);
			}
			ok(200);
			const tables = Object.entries(asWritten(who.sub, id, DATASETS[id].tables)).map(
				([name, t]) =>
					[
						name,
						{ row_count: t.row_count, version: t.version, n_columns: t.columns.length },
					] as const,
			);
			return json({
				facts: {
					stamped: true,
					tables: Object.fromEntries(tables),
					capabilities: Object.keys(
						'capabilities' in DATASETS[id].declared ? DATASETS[id].declared.capabilities : {},
					),
					problem: null,
					unreadable: {},
					published_labels: false,
					shown: shownOf(id),
				},
				unopenable: null,
			});
		}
		const facts = /^\/api\/datasets\/([^/]+)$/.exec(url.pathname);
		if (facts && req.method === 'GET') {
			const id = decodeURIComponent(facts[1] ?? '');
			const latest = url.searchParams.get('latest') === 'true';
			if (id === PLAIN_ID) {
				const asof = url.searchParams.get('asof');
				const then = asof === null ? null : asOf(who.sub, id, PLAIN_FACTS.tables, asof);
				if (then !== null && 'gone' in then) {
					ok(410);
					return json(then.gone, 410);
				}
				ok(200);
				return json({
					...PLAIN_FACTS,
					tables: then?.tables ?? heldTables(who.sub, id, PLAIN_FACTS.tables, latest),
					as_of: then?.as_of ?? null,
				});
			}
			if (id === FILMS_ID) {
				ok(200);
				return json(filmsFacts(who.sub, url));
			}
			const cannot = UNOPENABLE[id];
			if (cannot) {
				ok(cannot.status);
				return json({ detail: `dataset '${id}': ${cannot.reason}` }, cannot.status);
			}
			if (!isDataset(id)) {
				ok(404);
				return json({ detail: `unknown dataset ${id}` }, 404);
			}
			const asof = url.searchParams.get('asof');
			const then = asof === null ? null : asOf<TableAt>(who.sub, id, DATASETS[id].tables, asof);
			if (then !== null && 'gone' in then) {
				ok(410);
				return json(then.gone, 410);
			}
			ok(200);
			return json({
				id,
				source: 'lake',
				kind: 'sjobod',
				stamped: true,
				declared_by: applying(who.sub, url, id, DATASETS[id].declared).by,
				tables: then?.tables ?? heldTables(who.sub, id, DATASETS[id].tables, latest),
				as_of: then?.as_of ?? null,
				lacks: [],
				capabilities: DATASETS[id].capabilities,
				problem: null,
				unreadable: {},
				read_only: null,
				setup_limits: { vector_max_dim: 2048 },
			});
		}
		const plainRows = /^\/api\/datasets\/([^/]+)\/tables\/([^/]+)\/rows(?:\/(\d+))?$/.exec(
			url.pathname,
		);
		const plainFilter = /^\/api\/datasets\/([^/]+)\/tables\/([^/]+)\/(matches|values)$/.exec(
			url.pathname,
		);
		if (plainFilter && req.method === 'GET') {
			const plain = decodeURIComponent(plainFilter[1]!) === PLAIN_ID;
			const cells = plain
				? PLAIN_ROWS.map((row) => ({ rowid: row.rowid, cells: row.cells }))
				: (plainFilter[3] === 'values' ? CHUNKS : POINTS).map((chunk, rowid) => ({
						rowid,
						cells: chunkRow(chunk),
					}));
			ok(200);
			if (plainFilter[3] === 'values')
				return json(
					valuesHeld(
						url.searchParams.get('column') ?? '',
						cells.map(
							(row) => (row.cells as Record<string, unknown>)[url.searchParams.get('column') ?? ''],
						),
					),
				);
			const q = url.searchParams.get('q') ?? '';
			const filters = askedFilters(url.searchParams);
			return arrow(
				matchesAnswer(
					cells
						.filter(
							(row) =>
								(!q || String((row.cells as Record<string, unknown>).note).includes(q)) &&
								filters.every((f) => meets(row.cells, f)),
						)
						.map(({ rowid }) => rowid),
					cells.length,
				),
			);
		}
		if (plainRows && req.method === 'GET' && decodeURIComponent(plainRows[1] ?? '') === PLAIN_ID) {
			if (plainRows[3] === undefined) {
				// Tagged by the version of the table it read, as the viewer tags every data answer, and revalidated by it.
				const version = url.searchParams.get('version') ?? '3';
				const headers = {
					etag: `"survey-observations-v${version}"`,
					'cache-control': 'private, no-cache',
				};
				if (req.headers.get('if-none-match') === headers.etag) {
					ok(304);
					return new Response(null, { status: 304, headers });
				}
				const refused = refusedFilter(url.searchParams);
				if (refused !== null) {
					ok(422);
					return json(refused, 422);
				}
				ok(200);
				return arrow(plainPage(url.searchParams), headers);
			}
			ok(200);
			const row = PLAIN_ROWS[Number(plainRows[3])];
			return row
				? arrow(plainAnswer([row], { total: 1, offset: 0, limit: 1 }, { detail: true }))
				: json({ detail: 'no such row' }, 404);
		}
		if (
			plainRows &&
			req.method === 'GET' &&
			plainRows[3] === undefined &&
			decodeURIComponent(plainRows[1] ?? '') === 'lake~acme$letters' &&
			decodeURIComponent(plainRows[2] ?? '') === 'documents'
		) {
			// The letters' documents as plain rows, which the Schema panel opens: each column text, as their facts say.
			ok(200);
			const info = DATASETS['lake~acme$letters'].tables.documents;
			const columns = info.columns.map((c) => column(c.name, c.arrow_type, 'text'));
			return arrow(
				answerBytes(
					tableOf(
						DOCS.map(({ doc_id, title, collection, mime }, at) => ({
							_rowid: BigInt(at),
							doc_id,
							title,
							collection,
							mime,
						})),
						{
							columns: ['_rowid', ...columns.map((c) => c.name)],
							types: Object.fromEntries([
								['_rowid', new Uint64()],
								...columns.map((c) => [c.name, new Utf8()]),
							]),
							metadata: {
								page: JSON.stringify({
									table: info.name,
									qualified: `lake~acme$letters$${info.name}`,
									version: info.version,
									committed_at: info.committed_at,
									columns,
									total: DOCS.length,
									offset: 0,
									limit: 50,
									unread: [],
								}),
							},
						},
					),
				),
			);
		}
		if (plainRows && req.method === 'GET' && decodeURIComponent(plainRows[1] ?? '') === FILMS_ID) {
			const name = decodeURIComponent(plainRows[2] ?? '');
			const info = name in FILMS_TABLES ? FILMS_TABLES[name as keyof typeof FILMS_TABLES] : null;
			if (info === null || plainRows[3] !== undefined) {
				ok(404);
				return json({ detail: 'no such row' }, 404);
			}
			ok(200);
			const columns = info.columns.map((c) =>
				column(c.name, c.arrow_type, c.is_blob ? 'blob' : c.vector_dim ? 'vector' : 'text', {
					dim: c.vector_dim,
				}),
			);
			// No rows: each column as text beside the row id; no spec reads the films' own types.
			return arrow(
				answerBytes(
					tableOf([], {
						columns: ['_rowid', ...columns.map((c) => c.name)],
						types: Object.fromEntries([
							['_rowid', new Uint64()],
							...columns.map((c) => [c.name, new Utf8()]),
						]),
						metadata: {
							page: JSON.stringify({
								table: info.name,
								qualified: `${FILMS_ID}$${info.name}`,
								version: info.version,
								committed_at: info.committed_at,
								columns,
								total: 0,
								offset: 0,
								limit: Number(url.searchParams.get('limit') ?? 50),
								unread: columns.filter((c) => c.kind === 'vector').map((c) => c.name),
							}),
						},
					}),
				),
			);
		}
		const derived =
			/^\/api\/datasets\/([^/]+)\/tables\/([^/]+)\/(profile|atlas|graph|tree)(?:\/(check|rows|paths|neighbours))?$/.exec(
				url.pathname,
			);
		if (derived && req.method === 'GET' && decodeURIComponent(derived[1] ?? '') === PLAIN_ID) {
			ok(200);
			const [, , , read, part] = derived;
			const params = url.searchParams;
			if (read === 'profile') return json(plainProfile());
			if (read === 'graph' && part === 'rows')
				return arrow(nodePage(plainGraphRows(params), params));
			if (read === 'graph' && part === 'paths') {
				const { nodes, edges } = plainGraph(params);
				const drawn = {
					entities: nodes.map((n) => ({ ...n, mentions: Number(n.mentions), videos: 0 })),
					edges: edges.map((e) => ({ ...e, type: '', weight: 1 })),
				};
				return arrow(pathsAnswer(drawn, params.get('start') ?? '', params.get('end') ?? '', false));
			}
			if (read === 'tree' && part === 'rows') return arrow(nodePage(plainTreeRows(params), params));
			if (read === 'graph') {
				const graph = plainGraph(params);
				if (part === 'check') return json(graph.diagnostics);
				// Two parts, `nodes` (with the diagnostics) and `edges`, as the viewer's graph door answers them.
				return arrow(
					answerBytes(
						named(
							tableOf(graph.nodes, {
								columns: ['id', 'name', 'type', 'mentions', 'rows', 'first'],
								types: {
									type: new Dictionary(new Utf8(), new Int32()),
									mentions: new Int64(),
									rows: new Int64(),
									first: new Int64(),
								},
								metadata: { built: 'true', diagnostics: JSON.stringify(graph.diagnostics) },
							}),
							'nodes',
						),
						named(tableOf(graph.edges, { columns: ['source', 'target', 'description'] }), 'edges'),
					),
				);
			}
			if (read === 'tree') {
				const tree = plainTree(params);
				return json(part === 'check' ? tree.diagnostics : tree);
			}
			return arrow(plainAtlas(params));
		}
		const schema = /^\/api\/datasets\/([^/]+)\/schema$/.exec(url.pathname);
		if (schema && req.method === 'GET') {
			const id = decodeURIComponent(schema[1] ?? '');
			const named = versionsNamed(url);
			/** `tables` at the versions the read names (its page's), else at those the reader's open holds. */
			const at = <T extends TableAt>(tables: Record<string, T>): Record<string, T> =>
				named.size > 0
					? Object.fromEntries(
							Object.entries(tables).map(([name, info]) => [name, { ...info, ...named.get(name) }]),
						)
					: heldTables(who.sub, id, tables, false);
			if (id === PLAIN_ID) {
				ok(200);
				return json(
					schemaAnswer({
						...PLAIN_FACTS,
						tables: at(PLAIN_FACTS.tables),
						declared: null,
						declaredBy: null,
					}),
				);
			}
			if (id === FILMS_ID) {
				const described = viewerRecord(who.sub, url);
				ok(200);
				return json(
					schemaAnswer({
						id,
						source: 'lake',
						kind: 'sjobod',
						tables: at(FILMS_TABLES),
						declared: described ? (filmsDeclared(described) as SchemaOf['declared']) : null,
						declaredBy: described ? 'person' : null,
						setBy: described?.set_by,
						setAt: described?.set_at,
						suggestion: described ? null : suggestionOf(who.sub, id, url),
					}),
				);
			}
			if (!isDataset(id)) {
				ok(404);
				return json({ detail: `unknown dataset ${id}` }, 404);
			}
			const gone = goneOf(who.sub, id, url);
			if (gone) {
				ok(410);
				return gone;
			}
			ok(200);
			const applies = applying(who.sub, url, id, DATASETS[id].declared);
			return json(
				schemaAnswer({
					id,
					source: 'lake',
					kind: 'sjobod',
					tables: at(DATASETS[id].tables),
					declared: applies.declared,
					declaredBy: applies.by,
					setBy: applies.record?.set_by,
					setAt: applies.record?.set_at,
					stamped: true,
					overrides: applies.record ? { differs: applies.differs, changed: false } : null,
				}),
			);
		}
		const checked = /^\/api\/datasets\/([^/]+)\/check$/.exec(url.pathname);
		if (checked && req.method === 'GET') {
			const id = decodeURIComponent(checked[1] ?? '');
			const named = Object.fromEntries(versionsNamed(url));
			ok(200);
			return json(integrityOf(id, named));
		}
		const suggestion = /^\/api\/datasets\/([^/]+)\/descriptor\/suggestion$/.exec(url.pathname);
		if (suggestion && req.method === 'GET') {
			const id = decodeURIComponent(suggestion[1] ?? '');
			const films = suggestionOf(who.sub, id, url);
			if (films) {
				ok(200);
				return json(films);
			}
			if (!isDataset(id)) {
				ok(404);
				return json({ detail: `unknown dataset ${id}` }, 404);
			}
			ok(200);
			return json(
				stampedSuggestion(
					id,
					DATASETS[id].declared,
					DATASETS[id].tables,
					viewerRecord(who.sub, url, id),
				),
			);
		}
		const descriptor = /^\/api\/datasets\/([^/]+)\/descriptor$/.exec(url.pathname);
		if (descriptor && req.method === 'GET') {
			const id = decodeURIComponent(descriptor[1] ?? '');
			if (faultOf(who.sub, url.pathname) === 'refused') {
				ok(403);
				return json({ detail: 'the lakehouse refused the read' }, 403);
			}
			const described = id === FILMS_ID ? viewerRecord(who.sub, url) : null;
			if (described) {
				ok(200);
				return json({ id, tables: FILMS_TABLES, declared: filmsDeclared(described) });
			}
			if (!isDataset(id)) {
				ok(404);
				return json({ detail: `unknown dataset ${id}` }, 404);
			}
			const gone = goneOf(who.sub, id, url);
			if (gone) {
				ok(410);
				return gone;
			}
			ok(200);
			const latest = url.searchParams.get('latest') === 'true';
			const named = versionsNamed(url);
			// At the versions the read names (its page's), else at those the reader's open holds.
			const tables =
				named.size > 0
					? Object.fromEntries(
							Object.entries(DATASETS[id].tables).map(([name, info]) => [
								name,
								{ ...info, ...named.get(name) },
							]),
						)
					: heldTables(who.sub, id, DATASETS[id].tables, latest);
			return json({
				id,
				tables,
				declared: applying(who.sub, url, id, DATASETS[id].declared).declared,
			});
		}
		if (url.pathname === '/api/signed-media' && req.method === 'POST') {
			if (faultOf(who.sub, url.pathname) === 'fail') {
				ok(503);
				return json({ detail: 'the viewer could not sign the media' }, 503);
			}
			const date = new Date().toUTCString();
			const body = (await req.json()) as {
				dataset: string;
				items: { role: string; doc_id: string; keys?: string[] }[];
			};
			if (body.dataset === REELS) {
				record(who.sub, {
					service: 'viewer',
					method: req.method,
					path: url.pathname,
					status: 200,
					items: body.items.map((item) => `${item.role}:${item.doc_id}:${item.keys?.join('/')}`),
				});
				return json(
					{
						urls: body.items.map((item) => {
							const chunk = Number(item.keys?.[0] ?? -1);
							if (item.role !== 'frame' || !REEL_POINTS.some((p) => p.chunk_id === chunk)) {
								return { detail: 'frame not extracted yet' };
							}
							const token = crypto.randomUUID();
							const exp = Date.now() / 1000 + 300;
							signedReels.set(token, { chunk, exp });
							return { url: `/api/signed-media/${token}`, expires_at: exp };
						}),
					},
					200,
					{ date },
				);
			}
			if (body.dataset === PLAIN_ID) {
				ok(200);
				// A plain row's blob cell, by its row id.
				return json(
					{
						urls: body.items.map((item) => {
							const row = (item as { row?: number }).row;
							if (item.role !== 'cell' || row === undefined) return { detail: 'not a cell' };
							const token = crypto.randomUUID();
							const exp = Date.now() / 1000 + 300;
							signedCells.set(token, { row, exp });
							return { url: `/api/signed-media/${token}`, expires_at: exp, size: imageSize(row) };
						}),
					},
					200,
					{ date },
				);
			}
			ok(200);
			return json(
				{
					urls: body.items.map((item) => {
						if (item.role === 'media' && TIMED_MEDIA[item.doc_id]) {
							const token = crypto.randomUUID();
							const exp = Date.now() / 1000 + 300;
							signedTimed.set(token, { doc: item.doc_id, exp });
							return { url: `/api/signed-media/${token}`, expires_at: exp };
						}
						const doc = DOCS.find((d) => d.doc_id === item.doc_id);
						if (!doc) return { detail: 'doc_id not found' };
						const ofFrame = item.role === 'frame' || item.role === 'frame_thumbnail';
						if (ofFrame && doc.chunks[Number(item.keys?.[0] ?? -1)] === undefined) {
							return { detail: 'no frame for that chunk' };
						}
						const token = crypto.randomUUID();
						const exp = Date.now() / 1000 + (ttl.get(who.sub) ?? 300);
						signed.set(token, {
							doc,
							role: item.role,
							chunk: ofFrame ? Number(item.keys?.[0] ?? 0) : 0,
							exp,
						});
						return { url: `/api/signed-media/${token}`, expires_at: exp };
					}),
				},
				200,
				{ date },
			);
		}
		const dataset = url.searchParams.get('dataset');
		if (dataset !== null) {
			const gone = goneOf(who.sub, dataset, url);
			if (gone) {
				ok(410);
				return gone;
			}
		}
		if (url.pathname === '/api/health' && req.method === 'GET') {
			ok(200);
			return json({
				db: {
					path: 's3://lakehouse/acme',
					tables: ['chunks'],
					chunks: CHUNKS.length,
					documents: DOCS.length,
				},
				embed: { ok: true },
				rerank: { ok: true },
			});
		}
		if (url.pathname === '/api/documents' && req.method === 'GET') {
			// `Broken` meets a viewer whose documents read fails.
			if (who.name === 'Broken') {
				ok(503);
				return json({ detail: 'the documents table could not be opened' }, 503);
			}
			// The films once a person described them list no document here: the spec reads their description, not their media.
			if (!isDataset(dataset) && !(dataset === FILMS_ID && viewerRecord(who.sub, url))) {
				ok(404);
				return json({ detail: 'unknown dataset' }, 404);
			}
			const page = Number(url.searchParams.get('page') ?? 1);
			const perPage = Number(url.searchParams.get('per_page') ?? 24);
			const letters = DOCS.map(({ doc_id, title, collection, mime }) => ({
				doc_id,
				title,
				collection,
				mime,
			}));
			// A person's write of the documents adds a letter from its version on.
			const since = written.get(who.sub)?.get(tableKey('lake~acme$letters', 'documents'));
			const docs =
				dataset !== 'lake~acme$letters'
					? []
					: since !== undefined &&
						  versionRead(who.sub, dataset, url, 'documents', 3) >= since.version
						? [...letters, WRITTEN_LETTER]
						: letters;
			ok(200);
			// A dataset with no document answers no column and no row, with its page.
			return arrow(
				answerBytes(
					tableOf(docs.slice((page - 1) * perPage, page * perPage), {
						metadata: { page: JSON.stringify(listingPage(docs.length, page, perPage)) },
					}),
				),
			);
		}
		if (url.pathname === '/api/document' && req.method === 'GET') {
			const doc =
				dataset === 'lake~acme$letters'
					? DOCS.find((d) => d.doc_id === url.searchParams.get('key'))
					: undefined;
			if (!doc) {
				ok(404);
				return json({ detail: 'no document by that key' }, 404);
			}
			ok(200);
			const { doc_id, title, collection, mime } = doc;
			return arrow(answerBytes(tableOf([{ doc_id, title, collection, mime }])));
		}
		if (url.pathname === '/api/rows' && req.method === 'GET') {
			const page = Number(url.searchParams.get('page') ?? 1);
			const perPage = Number(url.searchParams.get('per_page') ?? 20);
			ok(200);
			if (dataset !== 'lake~acme$memos') {
				const found = CHUNKS.filter((chunk) => admitted(chunk, url.searchParams));
				return arrow(
					answerBytes(
						chunkTable(
							found.slice((page - 1) * perPage, page * perPage).map((chunk) => chunkRow(chunk)),
							{ page: JSON.stringify(listingPage(found.length, page, perPage)) },
						),
					),
				);
			}
			return arrow(
				answerBytes(
					tableOf(
						MEMOS.slice((page - 1) * perPage, page * perPage).map((m) => ({
							...m,
							line: BigInt(m.line),
						})),
						{
							metadata: {
								page: JSON.stringify(listingPage(MEMOS.length, page, perPage)),
								cut_at: '8192',
								binary: '[]',
							},
						},
					),
				),
			);
		}
		if (url.pathname === '/api/row' && req.method === 'GET') {
			const key = url.searchParams.getAll('key');
			const memo = MEMOS.findIndex((m) => m.memo_id === key[0] && String(m.line) === key[1]);
			if (dataset === 'lake~acme$memos' && memo >= 0) {
				ok(200);
				const { memo_id, line, title, text } = MEMOS[memo]!;
				return arrow(
					rowInFull(
						{ table: 'memos', qualified: `${dataset}$memos`, ...tableAt(2) },
						memo,
						{ memo_id, line: BigInt(line), title, text },
						[
							column('memo_id', 'string', 'text'),
							column('line', 'int64', 'integer'),
							column('title', 'string', 'text'),
							column('text', 'string', 'text'),
						],
						{ line: new Int64() },
					),
				);
			}
			const found = CHUNKS.find((c) => c.doc.doc_id === key[0] && String(c.chunk_id) === key[1]);
			const doc = DOCS.findIndex((d) => d.doc_id === key[0]);
			if (!found && doc >= 0) {
				// No part of the document by that key: the document's own row.
				ok(200);
				const { doc_id, title, collection } = DOCS[doc]!;
				const cells = { doc_id, title, collection };
				const at = tableAt(versionRead(who.sub, dataset ?? '', url, 'documents', 3));
				return arrow(
					rowInFull(
						{ table: 'documents', qualified: `${dataset}$documents`, ...at },
						doc,
						cells,
						Object.keys(cells).map((name) => column(name, 'string', 'text')),
						{},
					),
				);
			}
			if (!found) {
				ok(404);
				return json({ detail: `the dataset holds no row by the key ${key.join(', ')}` }, 404);
			}
			ok(200);
			const version = versionRead(who.sub, dataset ?? '', url, 'chunks', 3);
			return arrow(chunkInFull(dataset ?? '', found, version));
		}
		if (url.pathname === '/api/neighbours' && req.method === 'GET') {
			const key = url.searchParams.getAll('key');
			const at = CHUNKS.findIndex((c) => c.doc.doc_id === key[0] && String(c.chunk_id) === key[1]);
			if (dataset !== 'lake~acme$letters' || at < 0) {
				ok(404);
				return json({ detail: `the dataset holds no row by the key ${key.join(', ')}` }, 404);
			}
			ok(200);
			// The two parts after the one asked of, round the end: so a part of the dataset is in no list of theirs.
			const near = [1, 2].map((step) => ({
				...chunkRow(CHUNKS[(at + step) % CHUNKS.length]!),
				_distance: step / 4,
			}));
			const compared = {
				vectors: 'chunks.embedding',
				model: 'mock-embedder',
				metric: 'cosine',
				indexed: false,
				why: null,
			};
			return arrow(answerBytes(chunkTable(near, { neighbours: JSON.stringify(compared) })));
		}
		if (url.pathname === '/api/columns' && req.method === 'GET') {
			ok(200);
			return json(CHUNK_COLUMNS);
		}
		// Found, then fetched: the manifest lists the document's rows in chunks, each fetched by its id alone.
		const chunk = /^\/api\/doc-chunks\/([0-9a-f]{32})$/.exec(url.pathname)?.[1];
		if ((chunk || url.pathname === '/api/doc-chunks') && req.method === 'GET') {
			const parts = PARTED.find(({ id, rows }) =>
				chunk
					? spansOf(rows.length).some((_, i) => chunkIdOf(id, 'parts', i) === chunk)
					: id === url.searchParams.get('key'),
			);
			// A key no document has is one no row carries: a manifest of no chunk.
			if (!parts && !chunk) {
				ok(200);
				return arrow(
					answerBytes(tableOf([], { metadata: { doc_id: url.searchParams.get('key') ?? '' } })),
					{ 'cache-control': 'private, no-cache' },
				);
			}
			if (!parts) {
				ok(404);
				return json({ detail: 'the chunk is no longer part of the table' }, 404);
			}
			const { id, rows, types } = parts;
			const spans = spansOf(rows.length);
			const idOf = (_span: unknown, i: number) => chunkIdOf(id, 'parts', i);
			const body = (span: { start: number; end: number }) =>
				answerBytes(
					tableOf(rows.slice(span.start, span.end), {
						types,
						metadata: { doc_id: id, binary: '[]' },
					}),
				);
			if (chunk) {
				const span = spanAsked(url, chunk, idOf, spans);
				if (!span) {
					ok(404);
					return json({ detail: 'the chunk is no longer part of the table' }, 404);
				}
				ok(200);
				return arrow(body(span), { 'cache-control': 'private, max-age=31536000, immutable' });
			}
			const u32 = new Uint32();
			ok(200);
			return arrow(
				answerBytes(
					tableOf(
						spans.map((span, i) => ({
							id: idOf(span, i),
							fragment: 0,
							start: span.start,
							end: span.end,
							rows: span.end - span.start,
							group: 'parts',
							bytes: body(span).byteLength,
						})),
						{
							types: { fragment: u32, start: u32, end: u32, rows: u32, bytes: u32 },
							metadata: { doc_id: id },
						},
					),
				),
				{ 'cache-control': 'private, no-cache' },
			);
		}
		if (url.pathname === '/api/diarization' && req.method === 'GET') {
			ok(200);
			// Not built: no column and no row.
			return arrow(
				answerBytes(
					tableOf([], {
						metadata: { built: 'false', doc_id: url.searchParams.get('key') ?? '' },
					}),
				),
			);
		}
		const pointsChunk = /^\/api\/atlas\/points\/([0-9a-f]{32})$/.exec(url.pathname);
		const fault = faultOf(who.sub, url.pathname);
		if (fault === 'slow') await Bun.sleep(2500);
		if (fault === 'fail') {
			ok(500);
			return json({ detail: 'the viewer could not read the table' }, 500);
		}
		if (url.pathname === '/api/atlas/status' && req.method === 'GET') {
			ok(200);
			const built = fault !== 'unbuilt';
			return json({
				projected: built,
				space: 'umap',
				spaces: { umap: built },
			});
		}
		// A task's rows by key, as the viewer's by-key door answers them: the rows found, unordered, with the key fields.
		if (url.pathname === '/api/atlas/chunks/by-key' && req.method === 'POST') {
			const { keys } = (await req.json()) as { keys: { doc_id: string; keys: string[] }[] };
			ok(200);
			if (dataset === 'lake~acme$memos')
				return arrow(
					answerBytes(
						tableOf(
							MEMOS.filter((m) =>
								keys.some((k) => k.doc_id === m.memo_id && k.keys[0] === String(m.line)),
							).map((m) => ({ ...m, line: BigInt(m.line) })),
							{ metadata: { key_fields: JSON.stringify(['memo_id', 'line']) } },
						),
					),
				);
			// A recorded dataset's row, as the viewer answered it for that unit (`seeded-answers.json`).
			const recorded = keys.map((k) =>
				SEEDED.get(
					seededKey(
						'/api/atlas/chunks/by-key',
						new URLSearchParams({ dataset: dataset ?? '', unit: [k.doc_id, ...k.keys].join('/') }),
					),
				),
			);
			const [first] = recorded;
			if (first) return recordedAnswer(first);
			return arrow(
				answerBytes(
					chunkTable(
						CHUNKS.filter((c) =>
							keys.some((k) => k.doc_id === c.doc.doc_id && k.keys[0] === String(c.chunk_id)),
						).map((c) => chunkRow(c)),
						{ key_fields: JSON.stringify(['doc_id', 'chunk_id']) },
					),
				),
			);
		}
		if (url.pathname === '/api/atlas/matches' && req.method === 'GET') {
			const points = pointsOf(otherPoints(who.sub) ?? dataset);
			ok(200);
			return arrow(
				matchesAnswer(
					points.flatMap((point, rowid) => (admitted(point, url.searchParams) ? [rowid] : [])),
					points.length,
				),
			);
		}
		if (url.pathname === '/api/atlas/distribution') {
			const points = pointsOf(otherPoints(who.sub) ?? dataset);
			const column = url.searchParams.get('column') ?? '';
			if (!shownOnMap(dataset, column)) {
				ok(400);
				return json(
					{
						detail: `the dataset's description shows no column '${column}' of the items of the map 'umap'`,
						status: 400,
					},
					400,
				);
			}
			const selected =
				req.method === 'POST'
					? ((await req.json()) as { rowids: number[]; of: number; like: { edges: number[] } })
					: null;
			ok(200);
			return json(durationsSpread(points, selected));
		}
		if (url.pathname === '/api/atlas/chunks' && req.method === 'POST') {
			const { rowids } = (await req.json()) as { rowids: number[] };
			ok(200);
			return arrow(
				searchStream(
					rowids.flatMap((rowid) => {
						const point = pointsOf(dataset)[rowid];
						return point ? [point] : [];
					}),
				),
			);
		}
		if (url.pathname === '/api/graph/status' && req.method === 'GET') {
			ok(200);
			const built = fault !== 'unbuilt';
			return json({
				built,
				entities: built ? graphOf(dataset).entities.length : 0,
				relations: built ? graphOf(dataset).edges.length : 0,
				mentions: 11,
				videos: 3,
				cut:
					fault === 'sampled'
						? 'relationships 2,000 of 9,000 rows read; the read stopped at 72 MiB of values'
						: null,
			});
		}
		if (url.pathname === '/api/graph/subgraph' && req.method === 'GET') {
			ok(200);
			const held = graphOf(dataset, fault);
			const graph = fault === 'both-ways' ? bothWays(held) : held;
			const center = nodeNamed(graph, url.searchParams.get('entity_id') ?? '')?.id;
			const edges = center
				? graph.edges.filter((e) => e.source === center || e.target === center)
				: graph.edges;
			const ids = new Set(center ? [center, ...edges.flatMap((e) => [e.source, e.target])] : []);
			const nodes = graph.entities.filter((e) => !center || ids.has(e.id));
			return arrow(
				answerBytes(
					named(
						tableOf(
							nodes.map((n) => ({ ...n, mentions: BigInt(n.mentions), videos: BigInt(n.videos) })),
							{
								columns: ['id', 'name', 'type', 'mentions', 'videos'],
								types: { type: CLOSED_TEXT() },
								metadata: { built: 'true' },
							},
						),
						'nodes',
					),
					named(
						tableOf(edges, {
							columns: ['source', 'target', 'description', 'type', 'weight'],
							types: { weight: new Float64() },
							metadata: { built: 'true' },
						}),
						'edges',
					),
				),
			);
		}
		if (url.pathname === '/api/graph/neighbours' && req.method === 'POST') {
			const { entity_id, shown } = (await req.json()) as { entity_id: string; shown: string[] };
			ok(200);
			return arrow(neighboursAnswer(wholeOf(graphOf(dataset)), entity_id, shown));
		}
		if (url.pathname === '/api/graph/paths' && req.method === 'GET') {
			ok(200);
			const [from, to] = [url.searchParams.get('from') ?? '', url.searchParams.get('to') ?? ''];
			return arrow(pathsAnswer(wholeOf(graphOf(dataset, fault)), from, to, fault === 'stopped'));
		}
		if (url.pathname === '/api/graph/rows' && req.method === 'POST') {
			const { entity_ids } = (await req.json()) as { entity_ids: string[] };
			ok(200);
			const cut = 'no row of the dataset holds the words of 2 of the 4 passages';
			const graph = wholeOf(graphOf(dataset));
			const mentioned = entity_ids.filter((id) => nodeNamed(graph, id)?.mentions !== 0);
			return arrow(rowsAnswer(mentioned, fault === 'sampled' ? cut : null));
		}
		if (url.pathname === '/api/graph/entity' && req.method === 'GET') {
			const graph = wholeOf(graphOf(dataset, fault));
			const asked = url.searchParams.get('id') ?? '';
			const found = nodeNamed(graph, asked);
			ok(200);
			const linked = graph.edges.filter((e) => e.source === found?.id || e.target === found?.id);
			const built = { built: 'true' };
			const why = { why: `the graph holds no node “${asked}”` };
			// How many more of each list there are; the crowd's are more than an answer holds.
			const more = (n: number) => ({ ...built, more: String(fault === CROWDED ? n : 0) });
			// Four parts, as the viewer's entity door answers them; an unknown id has no entity row, and says why.
			return arrow(
				answerBytes(
					named(
						tableOf(
							found
								? [
										{
											entity_id: found.id,
											name: found.name,
											entity_type: found.type,
											mention_count: BigInt(found.mentions),
										},
									]
								: [],
							{
								columns: ['entity_id', 'name', 'entity_type', 'mention_count'],
								types: {
									entity_id: new Utf8(),
									name: new Utf8(),
									entity_type: CLOSED_TEXT(),
									mention_count: new Int64(),
								},
								metadata: found ? built : { ...built, ...why },
							},
						),
						'entity',
					),
					named(
						tableOf(
							found
								? CHUNKS.slice(0, 2).map(({ doc, chunk_id }) => ({
										passage_id: `${graph.passages}:${doc.doc_id}/${chunk_id}`,
										doc_id: doc.doc_id,
										title: doc.title,
										start: 12 + chunk_id * 30,
										end: 42 + chunk_id * 30,
										text: doc.chunks[chunk_id] ?? '',
									}))
								: [],
							{
								columns: ['passage_id', 'doc_id', 'title', 'start', 'end', 'text'],
								types: {
									passage_id: new Utf8(),
									doc_id: new Utf8(),
									title: new Utf8(),
									start: new Float64(),
									end: new Float64(),
									text: new Utf8(),
								},
								metadata: more(38),
							},
						),
						'passages',
					),
					named(
						tableOf(
							linked.map((e) => {
								const out = e.source === found?.id;
								const other = graph.entities.find((n) => n.id === (out ? e.target : e.source));
								return {
									entity_id: other?.id ?? '',
									name: other?.name ?? '',
									entity_type: other?.type ?? 'OTHER',
									direction: out ? 'out' : 'in',
									relation: e.type,
									description: e.description,
								};
							}),
							{
								columns: [
									'entity_id',
									'name',
									'entity_type',
									'direction',
									'relation',
									'description',
								],
								types: {
									entity_id: new Utf8(),
									name: new Utf8(),
									entity_type: CLOSED_TEXT(),
									direction: CLOSED_TEXT(),
									relation: new Utf8(),
									description: new Utf8(),
								},
								metadata: more(7),
							},
						),
						'neighbors',
					),
					named(
						tableOf([], {
							columns: ['entity_id', 'name', 'shared'],
							types: { entity_id: new Utf8(), name: new Utf8(), shared: new Int64() },
							metadata: more(0),
						}),
						'cooccur',
					),
				),
			);
		}
		if (url.pathname === '/api/graph/search' && req.method === 'GET') {
			ok(200);
			const q = (url.searchParams.get('q') ?? '').toLowerCase();
			return arrow(
				answerBytes(
					tableOf(
						graphOf(dataset, fault)
							.entities.filter((e) => e.name.toLowerCase().includes(q))
							.map((e) => ({
								entity_id: e.id,
								name: e.name,
								entity_type: e.type,
								mention_count: BigInt(e.mentions),
								videos: BigInt(e.videos),
							})),
						{
							columns: ['entity_id', 'name', 'entity_type', 'mention_count', 'videos'],
							types: {
								entity_id: new Utf8(),
								name: new Utf8(),
								entity_type: CLOSED_TEXT(),
								mention_count: new Int64(),
								videos: new Int64(),
							},
							metadata: { built: 'true' },
						},
					),
				),
			);
		}
		const queried = /^\/api\/datasets\/([^/]+)\/query(\/graph|\/items)?$/.exec(url.pathname);
		if (queried && req.method === 'POST') {
			const asked = (await req.json()) as AskedQuery;
			const graph = graphOf(decodeURIComponent(queried[1]!));
			if (queried[2] === '/items') {
				ok(200);
				// The items of `ITEMS` (`mock-query.ts`): two the dataset holds, by their row ids, and one it does not.
				return arrow(
					answerBytes(
						tableOf([{ rowid: 1n }, { rowid: 3n }], {
							types: { rowid: new Uint64() },
							metadata: { named: '3', missing: '1', cut: 'null' },
						}),
					),
				);
			}
			if (queried[2] !== undefined) {
				ok(200);
				return arrow(askedDrawing(graph, asked));
			}
			const answer = await askedQuery(graph, asked, req.signal);
			ok('refused' in answer ? answer.status : 200);
			return 'refused' in answer ? json(answer.refused, answer.status) : arrow(answer.bytes);
		}
		if (url.pathname === '/api/topics' && req.method === 'GET') {
			ok(200);
			const built = fault !== 'unbuilt';
			return json({
				built,
				layers: 2,
				n_chunks: CHUNKS.length,
				hierarchy: built ? TOPICS : null,
				noise_label: 'unclustered',
			});
		}
		const sampled = faultOf(who.sub, '/api/atlas/points') === 'sampled';
		const held = otherPoints(who.sub) ?? dataset ?? '';
		if (
			(url.pathname === '/api/atlas/points' ||
				url.pathname === '/api/atlas/sample' ||
				pointsChunk) &&
			req.method === 'GET'
		) {
			if (
				(dataset !== 'lake~acme$letters' &&
					dataset !== 'lake~acme$maps' &&
					dataset !== REELS &&
					// The films once described draw the letters' points: what the spec reads is the Atlas's gate.
					!(dataset === FILMS_ID && viewerRecord(who.sub, url) !== null)) ||
				fault === 'unbuilt'
			) {
				ok(400);
				return json({ detail: 'umap 2D projection not built yet' }, 400);
			}
			if (pointsChunk) {
				// A chunk is the person's read like the manifest (the gate above), sent to be kept: its id fixes its bytes.
				const points = pointsOf(held);
				const span = spanAsked(
					url,
					pointsChunk[1]!,
					(_s, i) => chunkIdOf(held, 'umap', i),
					spansOf(points.length),
				);
				if (!span) {
					ok(404);
					return json({ detail: 'the chunk is no longer part of the table' }, 404);
				}
				ok(200);
				return arrow(pointsStream(points.slice(span.start, span.end), span.start), {
					'cache-control': 'private, max-age=31536000, immutable',
				});
			}
			const sample = url.pathname === '/api/atlas/sample';
			// A sample is read at the version the manifest was planned at, which the page names.
			if (sample && url.searchParams.get('version') !== MOCK_POINTS_VERSION) {
				ok(422);
				return json({ detail: 'the sample is read at the version its manifest names' }, 422);
			}
			const etag = pointsEtag(`${held}${sampled ? '-sampled' : ''}${sample ? '-sample' : ''}`);
			const headers = { etag, 'cache-control': 'private, no-cache' };
			if (req.headers.get('if-none-match') === etag) {
				ok(304);
				return new Response(null, { status: 304, headers });
			}
			ok(200);
			return arrow(sample ? pointsSample(held) : pointsManifest(held, sampled), headers);
		}
		ok(404);
		return json({ detail: `unstubbed ${req.method} ${url.pathname}` }, 404);
	},
});

// ── search ──────────────────────────────────────────────────────────────────────────────────────

serving({
	port: MOCK_SEARCH_PORT,
	async fetch(req) {
		const url = new URL(req.url);
		const who = await authenticate('search', req, url);
		if (who instanceof Response) return who;
		const ok = (status: number): void =>
			record(who.sub, { service: 'search', method: req.method, path: url.pathname, status });
		if (url.pathname === '/api/search' && (req.method === 'GET' || req.method === 'POST')) {
			// The address names the dataset and its versions in both shapes. A search with a picture says the rest in its form.
			const form = req.method === 'POST' ? await req.formData() : null;
			const said = (name: string): string | null => {
				const value = (form ?? url.searchParams).get(name);
				return typeof value === 'string' ? value : null;
			};
			const gone = goneOf(who.sub, url.searchParams.get('dataset') ?? '', url);
			if (gone) {
				ok(410);
				return gone;
			}
			if (!isDataset(url.searchParams.get('dataset'))) {
				ok(404);
				return json({ detail: 'unknown dataset' }, 404);
			}
			const q = (said('q') ?? '').toLowerCase();
			// `fail` meets a search that fails; `repeated` answers several rows of one document, as a search over
			// a document's chunks does; a filter on a number whose value is none is refused.
			if (q === 'fail') {
				ok(500);
				return json({ detail: 'the search index could not be read' }, 500);
			}
			const params = new URLSearchParams(url.searchParams);
			for (const [name, value] of form ?? [])
				if (typeof value === 'string') params.append(name, value);
			const refused = refusedFilter(params);
			if (refused !== null) {
				ok(422);
				return json(refused, 422);
			}
			ok(200);
			// Several rows of one document: its chunks.
			const found = { dataset: url.searchParams.get('dataset') ?? '' };
			if (q === 'repeated') return arrow(searchStream(CHUNKS.slice(0, 3), found));
			const n = Number(said('n') ?? 30);
			return arrow(
				searchStream(CHUNKS.filter((chunk) => admitted(chunk, params)).slice(0, n), found),
			);
		}
		ok(404);
		return json({ detail: `unstubbed ${req.method} ${url.pathname}` }, 404);
	},
});

// ── the annotator ───────────────────────────────────────────────────────────────────────────────

Bun.serve({
	port: MOCK_ANNOTATOR_PORT,
	async fetch(req) {
		const url = new URL(req.url);
		const who = await authenticate('annotator', req, url);
		if (who instanceof Response) return who;
		const ok = (status: number): void =>
			record(who.sub, { service: 'annotator', method: req.method, path: url.pathname, status });
		const fault = faultOf(who.sub, url.pathname);
		if (fault === 'unauthorized' || (fault === 'unauthorized-write' && req.method !== 'GET')) {
			ok(401);
			return json({ detail: 'the token expired' }, 401, {
				'www-authenticate': 'DPoP error="invalid_token"',
			});
		}
		if (url.pathname === '/me' && req.method === 'GET') {
			registerName(who.sub, who.name);
			ok(200);
			return json({
				sub: who.sub,
				name: who.name,
				email: who.email,
				estate_admin: orgsOf(who.sub).some((o) => o.role === 'admin'),
				orgs: orgsOf(who.sub),
				projects: projectRolesOf(who.sub),
				projects_truncated: false,
			});
		}
		// Which tables labels of a dataset were published to, and who worked on them: here the lineage names every table.
		if (url.pathname === '/published' && req.method === 'GET') {
			ok(200);
			return json({ tables: [], more: false, people: { 'dex~carol': 'Carol Lind' } });
		}
		// A write tells the live streams of the person's world what it changed (`announcing`).
		return req.method === 'GET' ? serve() : announcing(who.sub, serve);
		async function serve(): Promise<Response> {
			if (who instanceof Response) return who;
			const annotations = await annotationsDoor(
				req,
				url,
				who.sub,
				(projectId) => permissionsOn(who.sub, projectId),
				(taskId) => taskOf(who.sub, taskId),
				ok,
				faultOf(who.sub, url.pathname),
				{
					read: (taskId) => draftOf(who.sub, taskId),
					write: (taskId, draft) => writeDraft(who.sub, taskId, draft),
				},
			);
			if (annotations) return annotations;
			const endpoint = faultOf(who.sub, '/api/assist/models') !== 'no-endpoint';
			const assist = await assistDoor(req, url, {
				perms: (projectId) => permissionsOn(who.sub, projectId),
				taskOf: (taskId) => taskOf(who.sub, taskId),
				record: ok,
				endpoint,
				fault,
			});
			if (assist) return assist;
			const judge = await judgeDoor(req, url, {
				sub: who.sub,
				record: ok,
				fault: fault === 'fail' || fault === 'left-review' ? fault : undefined,
				endpoint,
			});
			if (judge) return judge;
			const sampled = await samplingDoor(req, url, {
				sub: who.sub,
				record: ok,
				fault: fault === 'fail' ? fault : undefined,
				endpoint,
			});
			if (sampled) return sampled;
			const projects = await projectsDoor(req, url, {
				sub: who.sub,
				record: ok,
				fault: fault === 'fail' || fault === 'unbuilt' || fault === 'slow' ? fault : undefined,
				name: who.name,
				endpoint,
			});
			if (projects) return projects;
			const described = await descriptorsDoor(
				req,
				url,
				{ sub: who.sub, name: who.name },
				(dataset) => (isDataset(dataset) ? DATASETS[dataset].declared : null),
				ok,
			);
			if (described) return described;
			const shared = await viewsDoor(req, url, { sub: who.sub, name: who.name, record: ok });
			if (shared) return shared;
			ok(404);
			return json({ detail: `unstubbed ${req.method} ${url.pathname}` }, 404);
		}
	},
});

console.log(
	`mock services: viewer :${MOCK_VIEWER_PORT}, search :${MOCK_SEARCH_PORT}, annotator :${MOCK_ANNOTATOR_PORT}`,
);
