// The annotator's annotations door as the e2e mock serves it: a task's work is its draft (`mock-projects.ts`), read as
// Arrow IPC rows with the draft's revision in `X-Annotations-Version`, changed by one review delta that names the
// revision it was built from (a moved one is a 409), with its kept saves as its history. Its proposals are kept or
// removed all at once by `/proposals`, and its assist doors answer as the annotator does in front of the stand-in model
// endpoint (`annotator.model_endpoint.stand_in`).
//
// It refuses what the service's door refuses (`annotator.annotations.access`, `annotator.annotations.unit`), in its
// words: a key whose parts are not the dataset's identity (422), a project the caller may not view (404), a task that is
// not that project's (404), a unit that is not the task's (404), and a save the task takes no edit for (409 for its
// state, 403 for the caller).
import { LABEL_FORMAT } from '@workbench/labeling/label-format';
import { mayReadWork, type Draft, type Fault, type Row, type Task } from './mock-projects';
import {
	Bool,
	DataType,
	Dictionary,
	Field,
	Float32,
	Int32,
	Int64,
	List,
	Table,
	Utf8,
	tableToIPC,
	TimestampMicrosecond,
	vectorFromArray,
} from 'apache-arrow';

/** The columns of a task's work as the annotator answers them (`annotator.annotations.schema.EMPTY_SCHEMA`), after the
 *  unit's identity, which the canvas does not read. */
const COLUMNS: [string, DataType][] = [
	['id', new Utf8()],
	['task_id', new Utf8()],
	['shape_type', new Utf8()],
	['x', new Float32()],
	['y', new Float32()],
	['width', new Float32()],
	['height', new Float32()],
	['rotation', new Float32()],
	['polygon', new List(new Field('item', new Float32(), true))],
	// A brush mask's run lengths and the size of the picture they cover (label format 4).
	['mask', new Utf8()],
	['mask_height', new Int32()],
	['mask_width', new Int32()],
	['time_start', new Int64()],
	['time_end', new Int64()],
	['time_base_num', new Int32()],
	['time_base_den', new Int32()],
	['text', new Utf8()],
	['parent_id', new Utf8()],
	['char_start', new Int32()],
	['char_end', new Int32()],
	// The class, a dictionary of its names (label format 3, `annotator.projects.label_format.class_type`).
	['label', new Dictionary(new Utf8(), new Int32())],
	['status', new Utf8()],
	['source', new Utf8()],
	['reviewer', new Utf8()],
	['confidence', new Float32()],
	['uncertainty', new Float32()],
	['model_version', new Utf8()],
	['auto_accepted', new Bool()],
	['group', new Utf8()],
	['difficult', new Bool()],
	['metadata', new Utf8()],
	['links', new Utf8()],
	// Stamped by the annotator at a row's birth and at each edit of it.
	['created_at', new TimestampMicrosecond('UTC')],
	['updated_at', new TimestampMicrosecond('UTC')],
];

/** The schema metadata of a label format no page reads (the `other-format` fault). */
const OTHER_FORMAT = Object.fromEntries(Object.keys(LABEL_FORMAT).map((key) => [key, '999']));

/** The time base each mock document's dataset declares for it (`annotator.item_time`), by doc key: the recording's
 *  samples at its 8 kHz, the film's frames at its 25 a second (its WebM's average frame rate, measured with PyAV 19.0.2
 *  on the recorded file, 2026-12-09). A document absent here declares none. */
const TIME_BASES: Record<string, { num: number; den: number }> = {
	c41f0e2a9b7d3e15: { num: 1, den: 8000 },
	f1a07c3e9d2b4e68: { num: 1, den: 25 },
};

/** The metadata naming a unit's item's time base, as the annotator names it with the rows (`wire_table`). */
const timeBaseOf = (key: string): Record<string, string> => {
	const base = TIME_BASES[key.split('/')[0] ?? ''];
	return base ? { time_base: `${base.num}/${base.den}` } : {};
};

/** The rows the canvas reads, each with the links leaving it as its `links` cell (`[{"name", "to_shape"}]`), under the
 *  label format's version as the annotator stamps it. A spec answering a task's work itself (`page.route`) builds its
 *  body here. */
export function ipc(
	rows: Row[],
	links: Draft['links'],
	metadata: Record<string, string> = {},
): Uint8Array {
	const leaving = (id: string): string =>
		JSON.stringify(
			links.filter((l) => l.from_shape === id).map((l) => ({ name: l.name, to_shape: l.to_shape })),
		);
	// An int64 column holds bigints in apache-arrow; a time is a safe integer on the wire, so it is widened here. A
	// timestamp column's builder takes milliseconds since the epoch, which a row's ISO time is read as.
	const cell = (type: DataType, value: unknown): unknown =>
		DataType.isInt(type) && type.bitWidth === 64 && typeof value === 'number'
			? BigInt(value)
			: DataType.isTimestamp(type) && typeof value === 'string'
				? Date.parse(value)
				: value;
	const columns = Object.fromEntries(
		COLUMNS.map(([name, type]) => [
			name,
			vectorFromArray(
				rows.map((r) => cell(type, name === 'links' ? leaving(r.id) : (r[name] ?? null))),
				type,
			),
		]),
	);
	const table = new Table(columns);
	for (const [key, value] of Object.entries({ ...LABEL_FORMAT, ...metadata }))
		table.schema.metadata.set(key, value);
	return tableToIPC(table, 'stream');
}

/** The rows of `now` that differ from `before`'s (a new row, a changed one, one whose links changed), and the ids gone
 *  since, as the service's `?since=` read answers them (`annotator.annotations.wire._changes`). */
function changesSince(before: Work, now: Work, metadata: Record<string, string>): Uint8Array {
	const leaving = (work: Work, id: string): string =>
		canonical(work.links.filter((l) => l.from_shape === id));
	const prior = new Map(before.rows.map((r) => [String(r.id), r]));
	const changed = now.rows.filter((r) => {
		const was = prior.get(String(r.id));
		return (
			was === undefined ||
			canonical(was) !== canonical(r) ||
			leaving(before, String(r.id)) !== leaving(now, String(r.id))
		);
	});
	const held = new Set(now.rows.map((r) => String(r.id)));
	const deleted = [...prior.keys()].filter((id) => !held.has(id)).sort();
	return ipc(changed, now.links, { ...metadata, deleted: JSON.stringify(deleted) });
}

/** Each mock dataset's identity, as its descriptor declares it (`mock-services.ts`): a doc key and an integer chunk. */
const IDENTITY: Record<string, string[]> = {
	'lake~acme$letters': ['doc_id', 'chunk_id'],
	'lake~acme$maps': ['doc_id', 'chunk_id'],
	// The demo's recordings and films, as `scripts/seed_demo_corpus.py` declares them.
	'lake~demo$recordings': ['doc_id', 'speech_id', 'chunk_id'],
	'lake~demo$films': ['doc_id', 'speech_id', 'chunk_id'],
};

/** The service's refusal of a key its dataset's identity cannot name (`annotator.annotations.unit.parse_unit`). */
function keyRefusal(dataset: string, key: string): string | null {
	const fields = IDENTITY[dataset] ?? [];
	const parts = key.split('/');
	if (parts.length !== fields.length)
		return `unit key '${key}' has ${parts.length} part(s), and this dataset names a unit by ${fields.length}: ${fields.join('/')}`;
	for (const [i, part] of parts.slice(1).entries())
		if (!/^-?\d{1,19}$/.test(part))
			return `unit key '${key}': ${fields[i + 1]} is an integer, not '${part}'`;
	return null;
}

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

interface SaveBody {
	edits: ({ id: string } & Record<string, string>)[];
	inserts: Row[];
	geometry: {
		id: string;
		x: number;
		y: number;
		width: number;
		height: number;
		polygon: number[];
	}[];
	spans: { id: string; char_start: number; char_end: number }[];
	temporal: {
		id: string;
		time_start: number;
		time_end: number;
		time_base_num?: number | null;
		time_base_den?: number | null;
	}[];
	deletes: string[];
	links?: Draft['links'];
	base_version: number | null;
}

/** An item's work at one revision: its rows and links. */
interface Work {
	rows: Row[];
	links: Draft['links'];
}

/** What undoes one save (`store.ReverseChange`): the rows as they were before it (each one it changed or removed), the
 *  ids of the rows it added, and the links before it when it changed them. */
interface Undo {
	restore: Row[];
	remove: string[];
	links: Draft['links'] | null;
}

/** ``value`` as text with its keys in order, so two rows written in different key orders compare equal. */
const canonical = (value: unknown): string =>
	JSON.stringify(value, (_key, v: unknown) =>
		v && typeof v === 'object' && !Array.isArray(v)
			? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
			: v,
	);

/** What undoes the save that turned ``before`` into ``after`` (`ReverseChange.of`). */
function undoOf(before: Work, after: Work): Undo {
	const now = new Map(after.rows.map((r) => [r.id, canonical(r)]));
	const then = new Set(before.rows.map((r) => r.id));
	return {
		restore: before.rows.filter((r) => now.get(r.id) !== canonical(r)),
		remove: after.rows.filter((r) => !then.has(r.id)).map((r) => r.id),
		links: canonical(before.links) === canonical(after.links) ? null : before.links,
	};
}

/** ``work`` with ``undo`` applied (`ReverseChange.undo`): a row the save removed comes back after the others. */
function undoneBy(work: Work, undo: Undo): Work {
	const gone = new Set(undo.remove);
	const kept = new Map(work.rows.filter((r) => !gone.has(r.id)).map((r) => [r.id, r]));
	for (const row of undo.restore) kept.set(row.id, row);
	return { rows: [...kept.values()], links: undo.links ?? work.links };
}

/** Whether two states of the work hold the same rows (by id) and links. */
const sameWork = (a: Work, b: Work): boolean =>
	canonical(Object.fromEntries(a.rows.map((r) => [r.id, r]))) ===
		canonical(Object.fromEntries(b.rows.map((r) => [r.id, r]))) &&
	canonical(a.links) === canonical(b.links);

/** The undo of every save from the one that wrote ``revision`` to the draft's latest, oldest first, from the history's
 *  kept states; null when the history no longer keeps one of them. */
function undosFrom(draft: Draft, revision: number): Undo[] | null {
	const at = (version: number): Work | undefined => {
		if (version === 0) return { rows: [], links: [] };
		const kept = draft.history.find((h) => h.version === version);
		return kept && { rows: kept.rows, links: kept.links ?? [] };
	};
	const undos: Undo[] = [];
	for (let version = revision; version <= draft.revision; version++) {
		const before = at(version - 1);
		const after = at(version);
		if (!before || !after) return null;
		undos.push(undoOf(before, after));
	}
	return undos;
}

/** Answer one call to `/api/annotations/…`, or null when the path is not that door. `perms` is what the caller holds
 *  on a project; `record` writes the call's status into the ledger; `fault` is the spec's switch for this path; `work`
 *  reads and writes a task's draft, the one store of its work in progress. Nothing here
 *  reaches the lakehouse: a save is the annotator's own until a publish. */
export async function annotationsDoor(
	req: Request,
	url: URL,
	sub: string,
	perms: (projectId: string) => string[],
	taskOf: (taskId: string) => Task | undefined,
	record: (status: number) => void,
	fault: Fault | undefined,
	work: {
		read: (taskId: string) => Draft | undefined;
		write: (taskId: string, draft: Draft) => void;
	},
): Promise<Response | null> {
	const match = /^\/api\/annotations\/(.+?)(\/versions|\/revert|\/proposals)?$/.exec(url.pathname);
	if (!match) return null;
	const answer = (body: unknown, status = 200): Response => {
		record(status);
		return json(body, status);
	};
	if (fault === 'fail')
		return answer({ detail: 'the annotator could not read the task’s work' }, 503);
	const project = url.searchParams.get('project');
	const taskId = url.searchParams.get('task');
	const dataset = url.searchParams.get('dataset') ?? '';
	if (!project || !taskId) return answer({ detail: 'project and task: Field required' }, 422);
	const held = perms(project);
	if (!held.includes('can_view'))
		return answer({ detail: `No project ${project} that you can see` }, 404);
	const task = taskOf(taskId);
	if (!task || task.project_id !== project)
		return answer({ detail: `No task ${taskId} that you can see` }, 404);
	const key = decodeURIComponent(match[1] ?? '');
	// A task's draft holds its item's first unit (`annotator.annotations.access.work_unit`).
	if (task.source.where !== dataset || task.source.keys[0] !== key)
		return answer({ detail: `unit ${key} of dataset ${dataset} is not this item's` }, 404);
	if (req.method === 'GET' && !mayReadWork(task, sub, held))
		return answer(
			{
				detail:
					"you may not read this replica's work: only its annotator, or someone who may review it",
			},
			403,
		);
	if (req.method !== 'GET') {
		const edits: Record<string, string> = { claimed: 'can_annotate', in_review: 'can_review' };
		const relation = edits[task.state];
		if (!relation)
			return answer(
				{
					detail: `this item is ${task.state} — its shapes take edits only while it is claimed or in review`,
				},
				409,
			);
		if (!held.includes(relation))
			return answer({ detail: `you lack ${relation} on this item` }, 403);
		if (task.state === 'claimed' && task.assignee !== sub)
			return answer({ detail: 'another person holds this item' }, 403);
		if (task.state === 'in_review' && task.submitted_by === sub)
			return answer(
				{ detail: 'whoever submitted an item may not change it while it is reviewed' },
				403,
			);
	}
	const refused = keyRefusal(dataset, key);
	if (refused) return answer({ detail: refused }, 422);
	const draft = work.read(taskId);
	const version = draft?.revision ?? 0;

	if (match[2] && req.method === 'GET') {
		return answer(
			(draft?.history ?? []).toReversed().map((h) => ({
				version: h.version,
				timestamp: h.timestamp,
				author: h.author,
				count: h.rows.length,
			})),
		);
	}
	const since = url.searchParams.get('since');
	if (req.method === 'GET' && since !== null) {
		const from = Number(since);
		const now: Work = { rows: draft?.rows ?? [], links: draft?.links ?? [] };
		const kept = draft?.history.find((h) => h.version === from);
		const before: Work | null =
			from === version
				? now
				: from === 0
					? { rows: [], links: [] }
					: kept
						? { rows: kept.rows, links: kept.links ?? [] }
						: null;
		if (before === null || from > version)
			return answer(
				{
					detail: `annotations version ${since} not found: the history of task ${taskId} does not keep it`,
				},
				404,
			);
		record(200);
		return new Response(new Blob([new Uint8Array(changesSince(before, now, timeBaseOf(key)))]), {
			headers: {
				'content-type': 'application/vnd.apache.arrow.stream',
				'x-annotations-version': String(version),
				'x-annotations-since': since,
				'cache-control': 'no-store',
			},
		});
	}
	if (req.method === 'GET') {
		const at = url.searchParams.get('version');
		const past = at === null ? null : draft?.history.find((h) => h.version === Number(at));
		if (at !== null && !past)
			return answer(
				{
					detail: `annotations version ${at} not found: the history of task ${taskId} does not keep it`,
				},
				404,
			);
		record(200);
		return new Response(
			new Blob([
				new Uint8Array(
					ipc(
						past ? past.rows : (draft?.rows ?? []),
						past ? [] : (draft?.links ?? []),
						fault === 'other-format' ? OTHER_FORMAT : timeBaseOf(key),
					),
				),
			]),
			{
				headers: {
					'content-type': 'application/vnd.apache.arrow.stream',
					'x-annotations-version': String(past ? past.version : version),
					'cache-control': 'no-store',
				},
			},
		);
	}
	if (req.method !== 'POST') return null;
	if (match[2] === '/proposals') {
		// Every proposal of the work kept (the caller's now, still naming its model) or removed with its links, as one
		// revision built on the one the caller read (`annotations.proposals`).
		const { action, base_version } = (await req.json()) as { action: string; base_version: number };
		if (action !== 'keep' && action !== 'remove')
			return answer({ detail: "action: Input should be 'keep' or 'remove'" }, 422);
		if (base_version !== version)
			return answer(
				{ detail: `annotations changed on the server (loaded v${base_version}, now v${version})` },
				409,
			);
		const held = draft?.rows ?? [];
		const proposed = new Set(held.filter((r) => r.status === 'prediction').map((r) => r.id));
		const rows =
			action === 'remove'
				? held.filter((r) => !proposed.has(r.id))
				: held.map((r) => (proposed.has(r.id) ? { ...r, status: 'accepted', reviewer: sub } : r));
		const links = (draft?.links ?? []).filter(
			(l) => action === 'keep' || (!proposed.has(l.from_shape) && !proposed.has(l.to_shape)),
		);
		if (proposed.size === 0) return answer({ settled: 0, version });
		const next = version + 1;
		work.write(taskId, {
			rows,
			links,
			revision: next,
			history: [
				...(draft?.history ?? []),
				{
					version: next,
					timestamp: new Date().toISOString(),
					author: sub.replace(/^user:/, ''),
					rows,
					links,
				},
			].slice(-50),
		});
		return answer({ settled: proposed.size, version: next });
	}
	if (match[2] === '/revert') {
		// The annotator's undo of one save (`annotations.revert`, `store.revert_save`): what that save changed or removed
		// put back and what it added taken away, by the undo its history keeps, while the work is as that save left it,
		// still at its revision or with every save since taken back again; written as a new revision of its own.
		const { revision } = (await req.json()) as { revision: number };
		const current = { rows: draft?.rows ?? [], links: draft?.links ?? [] };
		if (!draft || revision > version || revision < 1)
			return answer(
				{ detail: `annotations changed on the server (loaded v${revision}, now v${version})` },
				409,
			);
		const kept = undosFrom(draft, revision);
		if (!kept)
			return answer(
				{
					detail: `the history of this item's work no longer keeps the save that wrote v${revision}`,
				},
				409,
			);
		const [own, ...later] = kept;
		const left = later.toReversed().reduce(undoneBy, current);
		if (!own || !sameWork(left, current))
			return answer(
				{ detail: `annotations changed on the server (loaded v${revision}, now v${version})` },
				409,
			);
		const { rows, links } = structuredClone(undoneBy(current, own));
		const next = version + 1;
		work.write(taskId, {
			rows,
			links,
			revision: next,
			history: [
				...draft.history,
				{
					version: next,
					timestamp: new Date().toISOString(),
					author: sub.replace(/^user:/, ''),
					rows,
					links,
				},
			].slice(-50),
		});
		return answer({ saved: 1, version: next });
	}
	const b = (await req.json()) as SaveBody;
	// A row's status is one of four; a model's row names its version and score whatever its status, only a model's
	// row is a proposal, and only a model's row names a version (`schema.NewAnnotation`, `schema.EditAnnotation`).
	const STATUSES = ['accepted', 'reviewed', 'rejected', 'prediction'];
	for (const row of b.inserts) {
		const fromModel = typeof row.source === 'string' && row.source.startsWith('model:');
		const refusal =
			row.status !== undefined && !STATUSES.includes(String(row.status))
				? `inserts: status: Input should be ${STATUSES.map((v) => `'${v}'`).join(', ')}`
				: row.status === 'prediction' && !fromModel
					? 'inserts: a proposal names the model that made it (source model:<name>)'
					: fromModel &&
						  !(
								typeof row.model_version === 'string' &&
								row.model_version !== '' &&
								typeof row.confidence === 'number'
						  )
						? "inserts: a model's row names the model's version and its score"
						: row.model_version != null && !fromModel
							? 'inserts: only a model’s row names a model version'
							: null;
		if (refusal) return answer({ detail: refusal }, 422);
	}
	// A time is the item's frames or samples, in the base its dataset declares, which the annotator stamps: one stated in
	// another base is refused, and so is any time on an item whose dataset declares none (`annotator.item_time`).
	const base = TIME_BASES[key.split('/')[0] ?? ''];
	for (const row of [...b.inserts, ...b.temporal]) {
		if (row.time_start == null) continue;
		if (!base)
			return answer(
				{
					type: 'about:blank#undeclared-time-base',
					detail: `annotation ${row.id} is counted in units of time, and this item's dataset declares no frame or sample rate: the dataset must declare its time base`,
				},
				422,
			);
		if (
			row.time_base_num != null &&
			(row.time_base_num !== base.num || row.time_base_den !== base.den)
		)
			return answer(
				{
					type: 'about:blank#foreign-time-base',
					detail: `annotation ${row.id} counts its time in units of ${row.time_base_num}/${row.time_base_den} s, and this item's are ${base.num}/${base.den} s`,
				},
				422,
			);
	}
	const stamped = (row: Record<string, unknown>): Record<string, number> =>
		row.time_start == null || !base ? {} : { time_base_num: base.num, time_base_den: base.den };
	const rowsById = new Map([...(draft?.rows ?? []), ...b.inserts].map((r) => [r.id, r]));
	for (const edit of b.edits) {
		if (edit.status === undefined) continue;
		if (!STATUSES.includes(edit.status))
			return answer(
				{ detail: `edits: status: Input should be ${STATUSES.map((v) => `'${v}'`).join(', ')}` },
				422,
			);
		const source = rowsById.get(edit.id)?.source;
		if (
			edit.status === 'prediction' &&
			!(typeof source === 'string' && source.startsWith('model:'))
		)
			return answer(
				{ detail: `annotation ${edit.id} is a person's: only a model's shape is a proposal` },
				400,
			);
	}
	if (b.base_version === null || b.base_version === undefined)
		return answer(
			{
				detail: `this save did not state the version it was built from; the work is at v${version}. Re-read it and send that version as base_version.`,
				current_version: version,
			},
			409,
		);
	if (b.base_version !== version)
		return answer(
			{
				detail: `annotations changed on the server (loaded v${b.base_version}, now v${version})`,
				current_version: version,
			},
			409,
		);
	const existing = new Set((draft?.rows ?? []).map((r) => r.id));
	const twice = b.inserts.map((r) => r.id).filter((id) => existing.has(id));
	if (twice.length > 0)
		return answer(
			{
				detail: `annotation(s) ${JSON.stringify(twice)} already exist: a new shape takes an id of its own`,
			},
			409,
		);
	// New shapes first: a shape drawn and changed before the save arrives as its insert and its changes, by its new id.
	const current = [
		...(draft?.rows ?? []),
		...b.inserts.map((r) => ({ ...r, ...stamped(r), reviewer: sub })),
	];
	const ids = new Set(current.map((r) => r.id));
	const named = [
		...b.edits.map((e) => e.id),
		...b.geometry.map((g) => g.id),
		...b.spans.map((s) => s.id),
		...b.temporal.map((t) => t.id),
		...b.deletes,
	].filter((id) => !ids.has(id));
	if (named.length > 0)
		return answer(
			{
				detail: `annotation(s) ${JSON.stringify([...new Set(named)].sort())} are not this task's rows of its unit`,
			},
			404,
		);
	// The annotator keeps a row's attributes in its own spelling (`attributes_of`, `_metadata`), not as they were sent.
	const fresh = new Set(b.inserts.map((r) => r.id));
	for (const sent of [
		...b.inserts.map((r) => String(r.metadata ?? '')),
		...b.edits.map((e) => e.metadata),
	])
		if (sent !== undefined && keptMetadata(sent) === null)
			return answer({ detail: 'metadata is a JSON object of attributes' }, 422);
	const gone = new Set(b.deletes);
	const rows = current
		.filter((r) => !gone.has(r.id))
		.map((r) => {
			const edit = b.edits.find((e) => e.id === r.id);
			const metadata =
				edit?.metadata ?? (fresh.has(r.id) ? String((r as Row).metadata ?? '') : undefined);
			const geo = b.geometry.find((g) => g.id === r.id);
			const span = b.spans.find((s) => s.id === r.id);
			const time = b.temporal.find((t) => t.id === r.id);
			const touched = edit || geo || span || time;
			return {
				...r,
				...edit,
				...geo,
				...span,
				...(time ? { ...time, ...stamped(time) } : {}),
				...(touched ? { reviewer: sub } : {}),
				...(metadata === undefined ? {} : { metadata: keptMetadata(metadata) }),
			};
		});
	const links =
		b.links ?? (draft?.links ?? []).filter((l) => !gone.has(l.from_shape) && !gone.has(l.to_shape));
	// A link names two shapes the work holds after the save (`apply_save`).
	const kept = new Set(rows.map((r) => r.id));
	const dangling = [
		...new Set(links.flatMap((l) => [l.from_shape, l.to_shape]).filter((id) => !kept.has(id))),
	].sort();
	if (dangling.length > 0)
		return answer(
			{
				detail: `link(s) name shape(s) ${JSON.stringify(dangling)} this task's work does not hold`,
			},
			400,
		);
	const next = version + 1;
	work.write(taskId, {
		rows,
		links,
		revision: next,
		history: [
			...(draft?.history ?? []),
			{
				version: next,
				timestamp: new Date().toISOString(),
				author: sub.replace(/^user:/, ''),
				rows,
				links,
			},
		].slice(-50),
	});
	// A spec's `moved-after` on this unit: another save lands on top of this one before its answer is read.
	if (fault === 'moved-after')
		work.write(taskId, {
			rows,
			links,
			revision: next + 1,
			history: [
				...(work.read(taskId)?.history ?? []),
				{ version: next + 1, timestamp: new Date().toISOString(), author: 'someone', rows, links },
			].slice(-50),
		});
	return answer({ saved: b.inserts.length + b.edits.length + gone.size, version: next });
}

/** A row's attributes as the annotator keeps them (`annotator.annotations.work.attributes_of`, then `_metadata`): a JSON
 *  object whose every value is a string (other JSON as its text, null as ''), written with its keys sorted and every
 *  character past ASCII escaped, as Python's `json.dumps(..., sort_keys=True)` does; null for text that holds no object. */
function keptMetadata(raw: string): string | null {
	let parsed: unknown;
	try {
		parsed = raw === '' ? {} : JSON.parse(raw);
	} catch {
		return null;
	}
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
	const python = (value: unknown): string =>
		JSON.stringify(value).replace(
			/[\u0080-\uffff]/g,
			(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
		);
	const attributes = Object.entries(parsed as Record<string, unknown>)
		.map(([k, v]): [string, string] => [k, typeof v === 'string' ? v : v === null ? '' : python(v)])
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return python(Object.fromEntries(attributes));
}

/** The stand-in endpoint's models, as the annotator lists them (`annotator.model_endpoint.stand_in`): the judge
 *  proposes nothing, and the slow and the failing model judge as they propose. */
const VERSION = 'stand-in.1';
/** Every shape type: what the stand-ins that judge take (`stand_in.ANY_SHAPE`). */
const ANY_SHAPE = [
	'bbox',
	'polygon',
	'polyline',
	'keypoint',
	'mask',
	'tag',
	'text',
	'segment',
] as const;
const MODELS = [
	{
		name: 'stand-in-detector',
		version: VERSION,
		title: 'Stand-in detector',
		reads: ['image'],
		prompts: ['text', 'box'],
		returns: ['bbox'],
		assesses: [],
		compatible: null,
	},
	{
		name: 'stand-in-segmenter',
		version: VERSION,
		title: 'Stand-in segmenter',
		reads: ['image'],
		prompts: ['box', 'points'],
		returns: ['polygon'],
		assesses: [],
		compatible: null,
	},
	{
		name: 'stand-in-tagger',
		version: VERSION,
		title: 'Stand-in tagger',
		reads: ['image'],
		prompts: [],
		returns: ['tag'],
		assesses: [],
		compatible: null,
	},
	{
		name: 'stand-in-slow',
		version: VERSION,
		title: 'Stand-in that never answers',
		reads: ['image'],
		prompts: ['text', 'box'],
		returns: ['bbox'],
		assesses: ANY_SHAPE,
		compatible: null,
	},
	{
		name: 'stand-in-failing',
		version: VERSION,
		title: 'Stand-in that fails',
		reads: ['image'],
		prompts: ['text', 'box'],
		returns: ['bbox'],
		assesses: ANY_SHAPE,
		compatible: null,
	},
	{
		name: 'stand-in-judge',
		version: VERSION,
		title: 'Stand-in judge',
		reads: ['image'],
		prompts: [],
		returns: [],
		assesses: ANY_SHAPE,
		compatible: null,
	},
];

/** What the annotator says when the deployment names no model endpoint (`model_endpoint.client.NO_ENDPOINT`). */
const NO_ENDPOINT = 'assist is unavailable: this deployment names no model endpoint';

interface AssistBody {
	model: string;
	prompt: string | null;
	region: { x: number; y: number; width: number; height: number } | null;
	points: { x: number; y: number; positive: boolean }[];
	task_id: string;
}
const ASK_FIELDS = new Set(['model', 'prompt', 'region', 'points', 'task_id']);

/** The stand-in's answer, proposal for proposal: the detector's box where the person drew one (else a fixed box), the
 *  segmenter's diamond over its positive clicks' box padded by half a 120-pixel patch (or over the drawn box), its score
 *  rising with each click, the tagger's one tag from the item alone; each labelled with the task's first class (`pages`'
 *  `figure`, `sorting`'s `letter`). */
function proposals(body: AssistBody, label: string): Record<string, unknown>[] {
	if (body.model === 'stand-in-tagger')
		return [
			{
				shape_type: 'tag',
				x: 0,
				y: 0,
				width: 0,
				height: 0,
				polygon: [],
				label,
				text: '',
				score: 0.6,
			},
		];
	if (body.model === 'stand-in-segmenter') {
		let box = body.region ?? { x: 0, y: 0, width: 0, height: 0 };
		if (body.points.length > 0) {
			const anchors = body.points.filter((p) => p.positive);
			const at = anchors.length > 0 ? anchors : body.points;
			const xs = at.map((p) => p.x);
			const ys = at.map((p) => p.y);
			box = {
				x: Math.min(...xs) - 60,
				y: Math.min(...ys) - 60,
				width: Math.max(...xs) - Math.min(...xs) + 120,
				height: Math.max(...ys) - Math.min(...ys) + 120,
			};
		}
		const { x, y, width: w, height: h } = box;
		return [
			{
				shape_type: 'polygon',
				x,
				y,
				width: w,
				height: h,
				polygon: [x + w / 2, y, x + w, y + h / 2, x + w / 2, y + h, x, y + h / 2],
				label,
				text: '',
				score: Math.min(0.95, 0.75 + 0.05 * body.points.length),
			},
		];
	}
	const r = body.region ?? { x: 100, y: 100, width: 200, height: 80 };
	return [{ shape_type: 'bbox', ...r, polygon: [], label, text: '', score: 0.7 }];
}

const problem = (type: string, title: string, status: number, detail: string) => ({
	type: `about:blank#${type}`,
	title,
	status,
	detail,
});

/** A polygon the stand-in answers where a spec asks for a shape the item's classes may not take. */
const SEGMENT = {
	shape_type: 'polygon',
	x: 10,
	y: 10,
	width: 20,
	height: 20,
	polygon: [10, 10, 30, 10, 30, 30],
	label: '',
	text: '',
	score: 0.5,
};

/** The task's classes as its captured ontology names them; an entry that names no class is not one. */
function classesOf(task: Task): { name: string; tools: string[]; group: boolean }[] {
	const classes = task.ontology?.classes;
	if (!Array.isArray(classes)) return [];
	return classes.flatMap((c: unknown) => {
		if (!c || typeof c !== 'object' || !('name' in c) || typeof c.name !== 'string') return [];
		const tools = 'tools' in c && Array.isArray(c.tools) ? c.tools.map(String) : [];
		return [{ name: c.name, tools, group: 'group' in c && c.group === true }];
	});
}

/** The proposals the task's classes can take, and what was refused of the rest, as the annotator settles them
 *  (`assist._within_the_task`): a shape of a type no class takes is refused and said, and a label that is none of the
 *  task's classes, or one that only groups others, is not carried. */
function withinTheTask(
	found: Record<string, unknown>[],
	task: Task,
): { proposals: Record<string, unknown>[]; dropped: string[] } {
	const classes = classesOf(task);
	// Unconstrained when a class names no tool (`LabelOntology.tools`).
	const allowed = classes.some((c) => c.tools.length === 0)
		? new Set<string>()
		: new Set(classes.flatMap((c) => c.tools));
	const names = new Set(classes.filter((c) => !c.group).map((c) => c.name));
	const refused = new Map<string, number>();
	const kept: Record<string, unknown>[] = [];
	for (const p of found) {
		const shape = String(p.shape_type);
		if (allowed.size > 0 && !allowed.has(shape)) {
			refused.set(shape, (refused.get(shape) ?? 0) + 1);
			continue;
		}
		// Each under the id the annotator issues it with, which its saved row carries.
		kept.push({
			...p,
			id: crypto.randomUUID(),
			label: classes.length === 0 || names.has(String(p.label)) ? p.label : '',
		});
	}
	const takes = [...allowed].sort().join(', ');
	return {
		proposals: kept,
		dropped: [...refused]
			.sort()
			.map(
				([shape, n]) =>
					`${n} ${shape} proposal${n === 1 ? '' : 's'}: this item's classes take ${takes}`,
			),
	};
}

/** Who calls the assist door and how the mock answers them: ``perms`` what the caller holds on a project, ``taskOf``
 *  a task as they may read it, ``record`` the call's status into the ledger, ``endpoint`` false a deployment that names
 *  no model endpoint, and ``fault`` the spec's switch for this path. */
interface AssistCall {
	perms: (projectId: string) => string[];
	taskOf: (taskId: string) => Task | undefined;
	record: (status: number) => void;
	endpoint: boolean;
	fault: Fault | undefined;
}

/** Answer one call to `/api/assist/…`, or null when the path is not that door. Its gate is the service's: the
 *  annotating role on the project the request names (`assist.require_assist`), the task the ask names read in that
 *  project and the unit its own (`access.require_task_units`), and a picture to show (`assist.assist`). ``endpoint``
 *  false is a deployment that names no model endpoint (the spec's `no-endpoint` fault on `/api/assist/models`). The slow
 *  model is the annotator's timeout and the failing one its 502, answered at once: what the canvas meets, without the
 *  wait. A spec's fault on one unit's path makes the endpoint so for that unit alone: `slow` its timeout, `busy` its
 *  503 with `Retry-After`, `fail` its failure, `no-endpoint` unavailable; and `mixed` has the model answer a polygon
 *  beside what it found, `polygon` a polygon in its place (a shape `sorting`'s classes do not take). */
export async function assistDoor(
	req: Request,
	url: URL,
	{ perms, taskOf, record, endpoint, fault }: AssistCall,
): Promise<Response | null> {
	if (!url.pathname.startsWith('/api/assist/')) return null;
	const answer = (body: unknown, status = 200): Response => {
		record(status);
		return new Response(JSON.stringify(body), {
			status,
			headers: { 'content-type': status < 400 ? 'application/json' : 'application/problem+json' },
		});
	};
	const project = url.searchParams.get('project') ?? '';
	if (!perms(project).includes('can_annotate'))
		return answer({ detail: 'you lack can_annotate on this project' }, 403);
	if (url.pathname === '/api/assist/models' && req.method === 'GET')
		return answer(
			endpoint
				? { available: true, reason: '', models: MODELS }
				: { available: false, reason: NO_ENDPOINT, models: [] },
		);
	if (req.method !== 'POST') return null;
	const body = (await req.json()) as AssistBody;
	const extra = Object.keys(body).filter((k) => !ASK_FIELDS.has(k));
	if (extra.length > 0 || typeof body.model !== 'string' || typeof body.task_id !== 'string')
		return answer(
			problem(
				'validation',
				'Unprocessable Content',
				422,
				`the ask is not one: ${extra.join(', ')}`,
			),
			422,
		);
	const task = taskOf(body.task_id);
	if (!task || task.project_id !== project)
		return answer(
			problem('not-found', 'Not Found', 404, `No task ${body.task_id} that you can see`),
			404,
		);
	const key = decodeURIComponent(url.pathname.slice('/api/assist/'.length));
	const dataset = url.searchParams.get('dataset') ?? '';
	if (task.source.where !== dataset || task.source.keys[0] !== key)
		return answer(
			problem(
				'not-found',
				'Not Found',
				404,
				`unit ${key} of dataset ${dataset} is not this item's`,
			),
			404,
		);
	if (!endpoint || fault === 'no-endpoint')
		return answer(problem('no-model-endpoint', 'Service Unavailable', 503, NO_ENDPOINT), 503);
	if (task.media.kind !== 'image')
		return answer(
			problem(
				'model-refused-ask',
				'Unprocessable Content',
				422,
				`assist shows a model a picture, and this item is ${task.media.kind}`,
			),
			422,
		);
	if (fault === 'busy') {
		record(503);
		return new Response(
			JSON.stringify(
				problem(
					'model-endpoint-busy',
					'Service Unavailable',
					503,
					'the model endpoint is busy or unavailable for now',
				),
			),
			{ status: 503, headers: { 'content-type': 'application/problem+json', 'retry-after': '5' } },
		);
	}
	if (body.model === 'stand-in-slow' || fault === 'slow')
		return answer(
			problem(
				'model-endpoint-timeout',
				'Gateway Timeout',
				504,
				'the model endpoint did not answer within 30 s',
			),
			504,
		);
	if (body.model === 'stand-in-failing' || fault === 'fail')
		return answer(
			problem(
				'model-endpoint-failed',
				'Bad Gateway',
				502,
				body.model === 'stand-in-failing'
					? 'the model endpoint failed (500): stand-in-failing fails every ask'
					: 'the model endpoint failed (500)',
			),
			502,
		);
	if (!MODELS.some((m) => m.name === body.model))
		return answer(
			problem('not-found', 'Not Found', 404, 'the model endpoint serves no such model'),
			404,
		);
	const first = classesOf(task)[0]?.name ?? '';
	const outline = { ...SEGMENT, label: first };
	const found =
		fault === 'polygon'
			? [outline]
			: fault === 'mixed'
				? [...proposals(body, first), outline]
				: proposals(body, first);
	return answer({ model: body.model, version: VERSION, ...withinTheTask(found, task) });
}
