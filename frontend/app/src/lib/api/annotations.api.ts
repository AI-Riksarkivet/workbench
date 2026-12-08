/**
 * One unit's annotations, as the labeling canvas reads and writes them: the annotator's
 * `/api/annotations/<key>` door, same-origin on the DPoP seam (`client.ts`).
 *
 * WHICH PROJECT. Annotations are a project's: they live in the project's own table, and the door reads each unit
 * against the task whose item it is. So every URL here carries `?project=`, `?task=` and `?dataset=`, built once by
 * {@link annotationsUrl}; the save, the version history and a historical read all extend that one URL, so none of them
 * can name another project, task or unit.
 *
 * The read is Arrow IPC with the draft's revision in `X-Annotations-Version`, which a save echoes as `base_version`: a
 * table that moved under the reader answers 409, and the canvas reloads. The save takes no `Idempotency-Key`; the
 * version is what makes a resend safe, since a resend of a save that landed meets a moved version and is refused.
 *
 * The rows are a LAYER of the page's store (`@workbench/explorer-api/store`, `docs/design/data-path.md` §7): one entry
 * per (unit's door, revision). A save, or another person's, moves the layer to the revision it wrote from the rows that
 * changed since the one held (`?since=`), never reading the whole work again; the canvas's unsaved edits are its own
 * delta over it.
 */
import type { Table } from 'apache-arrow';
import { store, type Entry } from '@workbench/explorer-api/store';
import * as v from 'valibot';
import { parseVersions, signaturesOf, type AnnotationVersion } from '@workbench/labeling/history';
import type { SavePayload } from '@workbench/labeling/annotations-client';
import { labelFormatRefusal } from '@workbench/labeling/label-format';
import { proposalsFrom } from '#lib/canvas/proposal-rows.ts';
import { ownText, type OwnText, type TextRow } from '#lib/projects/grid-text.ts';
import { readBytes, readJSON, writeJSON, type ApiResult } from './client.ts';
import { serviceUrl } from './services.ts';

const UPSTREAM = 'the annotator';

/** The annotations door of one unit (`doc/…` key path) of a task's item: its project, its task and its dataset. */
export function annotationsUrl(unit: {
	project: string;
	task: string;
	dataset: string;
	key: string;
}): string {
	const path = unit.key.split('/').map(encodeURIComponent).join('/');
	const query = new URLSearchParams({
		project: unit.project,
		task: unit.task,
		dataset: unit.dataset,
	});
	return serviceUrl('annotator', `/api/annotations/${path}?${query}`);
}

/** `url` with `suffix` after its path and `extra` added to its query. */
function extend(url: string, suffix: string, extra: Record<string, string>): string {
	const [path, search = ''] = url.split('?');
	const params = new URLSearchParams(search);
	for (const [k, value] of Object.entries(extra)) params.set(k, value);
	return `${path}${suffix}?${params}`;
}

/** The store's kind of a label layer. */
const LABELS = 'labels';

/** A unit's work as the store holds it: the entry, its rows and the revision they are at. */
export interface Layer {
	entry: Entry;
	table: Table;
	version: number;
}

const layerOf = (entry: Entry): Layer => ({
	entry,
	table: entry.rows.table,
	version: Number(entry.version ?? '0'),
});

/** A table of a label format this page does not read, refused in `labelFormatRefusal`'s words. */
class RefusedFormat extends Error {}

/** `bytes` read as a store entry by `admit`, or the annotator's body refused: no Arrow, or a table of a label format
 *  this page does not read (`@workbench/labeling/label-format`). */
function admitted(admit: () => Entry): ApiResult<Layer> {
	try {
		const entry = admit();
		judgeFormat(entry.rows.table);
		return { ok: true, data: layerOf(entry) };
	} catch (err) {
		return {
			ok: false,
			status: 502,
			detail:
				err instanceof RefusedFormat
					? `${UPSTREAM} answered a table that ${err.message}`
					: `${UPSTREAM} answered a body that is not Arrow IPC: ${String(err)}`,
		};
	}
}

/** Refuse `table` when it names a label format this page does not read. */
function judgeFormat(table: Table): void {
	const refusal = labelFormatRefusal(table.schema.metadata);
	if (refusal !== null) throw new RefusedFormat(refusal);
}

/** The revision an annotations answer is at. */
const revisionOf = (headers: Headers): number =>
	Number(headers.get('x-annotations-version') ?? '0');

/** The unit's whole work at the revision it is at now, as a layer of the store; ``signal`` gives the read up, and
 *  ``arrived`` is called once the table's bytes are here, before they are decoded (the performance readout times an
 *  item's opening from it). */
export async function readLayer(
	url: string,
	signal?: AbortSignal,
	arrived?: () => void,
): Promise<ApiResult<Layer>> {
	const read = await readBytes(url, UPSTREAM, signal ? { signal } : {});
	if (!read.ok) return read;
	arrived?.();
	const version = String(revisionOf(read.data.headers));
	return admitted(() => store.admit(LABELS, url, version, read.data.bytes));
}

/** The unit's work at the revision it is at now, from `base`: only the rows changed since `base`'s revision are read
 *  and put over it (`ArrowStore.moveLayer`); a revision the history no longer keeps is read whole. */
export async function moveLayer(
	url: string,
	base: Entry,
	signal?: AbortSignal,
): Promise<ApiResult<Layer>> {
	const since = Number(base.version ?? '0');
	const read = await readBytes(
		extend(url, '', { since: String(since) }),
		UPSTREAM,
		signal ? { signal } : {},
	);
	if (!read.ok) return read.status === 404 ? readLayer(url, signal) : read;
	const version = revisionOf(read.data.headers);
	if (version === since) return { ok: true, data: layerOf(base) };
	// The merged layer keeps its base's schema, so the changes are judged by the format they name before they are put
	// over it.
	return admitted(() => store.moveLayer(base, version, read.data.bytes, judgeFormat));
}

/** The unit's work now: the layer the store holds moved to the revision it is at, or read whole when it holds none. */
function layerNow(url: string, signal?: AbortSignal): Promise<ApiResult<Layer>> {
	const held = store.latest(LABELS, url);
	return held ? moveLayer(url, held, signal) : readLayer(url, signal);
}

/** One save's answer: the rows it touched, the revision it wrote, and what the project's automatic acceptance did with
 *  the model's proposals it brought (ADR 0031), if anything. */
const SaveResultSchema = v.object({
	saved: v.number(),
	version: v.number(),
	automatic: v.nullish(v.picklist(['accepted', 'check'])),
	automatic_refused: v.nullish(v.string()),
});

/** A saved change whose model proposals, every one confident enough, the item's ontology kept from being accepted
 *  automatically: the item stays with its holder, and this says why. */
export interface NotAccepted {
	notAccepted: string;
}

/** Save one review delta as one version. `conflict` is the work having moved since the read, and `signed-out` a
 *  session that ended (the edits are the caller's to keep); any other refusal, and a save that got no answer (NOT
 *  CONFIRMED), throws with the door's words. */
export async function saveAnnotations(
	url: string,
	payload: SavePayload,
): Promise<'ok' | 'accepted' | 'check' | 'conflict' | 'signed-out' | NotAccepted> {
	const result = await writeJSON(url, payload, SaveResultSchema, UPSTREAM);
	// A save that brought a model's proposals the project's automatic acceptance took (ADR 0031): the item was accepted
	// with no person, or drawn for a person's check; either way it left its holder.
	if (result.ok)
		return result.data.automatic_refused
			? { notAccepted: result.data.automatic_refused }
			: (result.data.automatic ?? 'ok');
	// Only the work having moved is a conflict the canvas answers by reading again (the door names where it stands,
	// `current_version`); any other 409 (a shape that already exists, an item that takes no edit now) is said as it is.
	if (result.status === 409 && typeof result.extensions?.['current_version'] === 'number')
		return 'conflict';
	if (result.status === 401) return 'signed-out';
	throw new Error(result.detail);
}

/** The unit's edit history, most recent first. */
export async function fetchVersions(url: string, limit = 20): Promise<AnnotationVersion[]> {
	const read = await readJSON(
		extend(url, '/versions', { limit: String(limit) }),
		v.unknown(),
		UPSTREAM,
	);
	if (!read.ok) throw new Error(read.detail);
	return parseVersions(read.data);
}

/** A historical version's rows as id → signature, to diff against the rows on the canvas. */
export async function fetchVersionSignatures(
	url: string,
	version: number,
): Promise<Map<string, string>> {
	const read = await readBytes(extend(url, '', { version: String(version) }), UPSTREAM);
	if (!read.ok) throw new Error(read.detail);
	// A past save is held in the store as an answer of its own kind, never as the layer the canvas moves.
	const past = admitted(() => store.admit('labels-past', url, String(version), read.data.bytes));
	if (!past.ok) throw new Error(past.detail);
	return signaturesOf(past.data.table);
}

/** Save one change to a task's work and answer the revision it wrote (the revision a later change, an undo, is built
 *  on), or the door's own refusal: a 409 when the work moved since `base_version` or the item takes no edit now, a 403
 *  when it is not the caller's to edit. One item, one transaction, under its own row lock. */
export function saveWork(
	url: string,
	payload: SavePayload,
): Promise<ApiResult<v.InferOutput<typeof SaveResultSchema>>> {
	return writeJSON(url, payload, SaveResultSchema, UPSTREAM);
}

/** Undo, on the server, the save that wrote ``revision`` of a task's work (`POST /annotations/<unit>/revert`): what it
 *  changed or removed comes back whole, with its links, from the undo the history kept, while the work is still at that
 *  revision (a 409 when it moved). Answers the revision the undo wrote; undoing that one redoes the save. */
export function revertSave(
	url: string,
	revision: number,
): Promise<ApiResult<{ saved: number; version: number }>> {
	return writeJSON(extend(url, '/revert', {}), { revision }, SaveResultSchema, UPSTREAM);
}

const SettledSchema = v.object({ settled: v.number(), version: v.number() });

/** Keep or remove every proposal of a task's work at once (`POST /annotations/<unit>/proposals`), as one revision built
 *  on ``base`` (a 409 when the work moved): kept, each is the caller's and still names its model; removed, it goes with
 *  its links. Answers how many were settled and the revision written, which the revert door undoes like any save. */
export function settleProposals(
	url: string,
	action: 'keep' | 'remove',
	base: number,
): Promise<ApiResult<{ settled: number; version: number }>> {
	return writeJSON(
		extend(url, '/proposals', {}),
		{ action, base_version: base },
		SettledSchema,
		UPSTREAM,
	);
}

/** The revision the unit's work is at now when it holds every row of ``ids`` (a save that wrote them landed), else null;
 *  null too when the read fails. */
export async function revisionHolding(url: string, ids: readonly string[]): Promise<number | null> {
	const now = await layerNow(url);
	if (!now.ok) return null;
	const held = signaturesOf(now.data.table);
	return ids.every((id) => held.has(id)) ? now.data.version : null;
}

/** The ids of the unit's proposals that ``source`` (a model, `modelSource`) made and nobody kept or removed, read until
 *  ``signal`` aborts. */
export async function proposalsOf(
	url: string,
	source: string,
	signal: AbortSignal,
): Promise<ApiResult<{ ids: string[] }>> {
	const now = await layerNow(url, signal);
	if (!now.ok) return now;
	return { ok: true, data: { ids: proposalsFrom(now.data.table.toArray(), source) } };
}

/** The row of the unit's work that holds the item's own text (null: none does yet, so its dataset row's body is all
 *  there is), and the revision the work was read at. */
export async function ownTextOf(
	url: string,
): Promise<ApiResult<{ revision: number; own: OwnText | null }>> {
	const now = await layerNow(url);
	if (!now.ok) return now;
	const rows = now.data.table.toArray().map((row: { toJSON(): TextRow }) => row.toJSON());
	return { ok: true, data: { revision: now.data.version, own: ownText(rows) } };
}

/** The revision the unit's work is at now when its rows are those it held at ``before`` (0: before its first save, no
 *  rows), compared by id and each row's own fields (`signaturesOf`), else null; null too when either read fails. */
export async function heldAsAt(url: string, before: number): Promise<number | null> {
	const now = await layerNow(url);
	if (!now.ok) return null;
	let then: Map<string, string>;
	try {
		then = before === 0 ? new Map() : await fetchVersionSignatures(url, before);
	} catch {
		return null;
	}
	const held = signaturesOf(now.data.table);
	const same = held.size === then.size && [...held].every(([id, sig]) => then.get(id) === sig);
	return same ? now.data.version : null;
}
