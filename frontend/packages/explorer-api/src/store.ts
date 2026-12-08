/**
 * The page's one store of data answers (`docs/design/data-path.md` §7): every Arrow answer a service sends is decoded
 * here, once, into record batches, and every panel, list and canvas reads it from here. Nothing else in the frontend
 * decodes Arrow IPC (an oxlint rule, `frontend/.oxlintrc.json`, keeps apache-arrow's readers in this module).
 *
 * **An entry** is one answer: its kind (what door it is), its address (the dataset, table and request: the URL, and a
 * POST's body) and its version (the answer's `ETag`, which the viewer and search key by the versions of the tables they
 * read, or a task's revision for its labels). The same kind, address and version is the same entry: a second panel
 * asking for what the first holds gets the first's batches, not a copy, and a re-read whose `ETag` stands decodes
 * nothing.
 *
 * **Bytes** are the bodies the batches lie on. arrow-js reads a message body as a view onto the bytes it was given
 * when the body is 8-byte aligned (`MessageReader.readMessageBody`, apache-arrow 21.2.0 `src/ipc/message.ts:60-70`),
 * and each column's buffers as views onto that body (`VectorLoader.readData`, `src/visitor/vectorloader.ts:174-176`):
 * an answer's every column keeps the whole response's `ArrayBuffer` alive, so that buffer is what an entry costs. Each
 * distinct buffer is counted once however many entries lie on it (a label layer moved by a save lies on its base's).
 *
 * **Holding.** A view holds an entry while it shows it ({@link ArrowStore.hold}); a held entry is never evicted. Past
 * the budget, the entries no view holds go, least recently used first. A newer version of an address supersedes the
 * older, which goes as soon as nothing holds it.
 *
 * **A task's labels** are a layer: one entry per (task, revision) ({@link ArrowStore.moveLayer} moves it to the revision
 * a save wrote from the rows that save changed, never reading the base again). The person's unsaved edits are not in
 * the store: they are the canvas's delta, drawn over the layer.
 *
 * **Memory only.** The store lives in the page's memory and is dropped at sign-out ({@link ArrowStore.clear}); nothing
 * of it is written to IndexedDB, OPFS or storage.
 */
import { Message, RecordBatch, Table, tableFromIPC, tableToIPC } from 'apache-arrow';

import { Rows } from './arrow';

/** The budget a page starts with: about 25 of the heaviest page read, 10.2 MiB (`docs/PERFORMANCE.md` § The page's
 *  store, measured 2026-12-05). */
export const DEFAULT_BUDGET = 256 * 1024 * 1024;

/** How long an admitted entry stays claimed for the reader it was admitted for, before that reader holds it: long enough
 *  for a canvas's engine to start between its read and its first hold, after which an entry nobody took up is an
 *  ordinary unheld one. */
export const CLAIM_MS = 30_000;

/** A layer moved by saves lies on its base and every change since; past this many batches it is written once afresh. */
const LAYER_BATCHES = 64;

/** The schema-metadata key naming a part of a several-table answer. */
const PART_KEY = 'part';

/** The schema-metadata key of a layer's changes naming the ids gone since the revision they were read from. */
const DELETED_KEY = 'deleted';

/** The length prefix that marks an IPC message (and, followed by a zero length, the end of a stream). */
const CONTINUATION = -1;

/**
 * The body's IPC streams, each its own bytes, split at each stream's end-of-stream marker (the Arrow columnar format's
 * IPC streaming format: each message a continuation marker, its metadata's length, its metadata and its body; a stream
 * ends with a continuation marker and a zero length).
 *
 * Split here rather than read with `RecordBatchReader.readAll`: on arrow-js 21.2.0 a stream that holds no record
 * batch (a part with no rows, as pyarrow writes an empty table) is read as one with the stream after it, which then
 * answers under the wrong part or not at all (measured 2026-12-05).
 */
function streamsOf(bytes: Uint8Array): Uint8Array[] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const streams: Uint8Array[] = [];
	let start = 0;
	let at = 0;
	while (at + 4 <= bytes.length) {
		let length = view.getInt32(at, true);
		let metadataAt = at + 4;
		if (length === CONTINUATION) {
			if (at + 8 > bytes.length) break;
			length = view.getInt32(at + 4, true);
			metadataAt = at + 8;
		}
		if (length === 0) {
			at = metadataAt;
			streams.push(bytes.subarray(start, at));
			start = at;
			continue;
		}
		const message = Message.decode(bytes.subarray(metadataAt, metadataAt + length));
		at = metadataAt + length + Number(message.bodyLength);
	}
	if (start < bytes.length) streams.push(bytes.subarray(start));
	return streams;
}

/** Every part of an answer, by its schema's `part` (an answer of one table, which names none, is the part `''`). */
function partsOf(bytes: Uint8Array): Map<string, Rows> {
	const parts = new Map<string, Rows>();
	for (const stream of streamsOf(bytes)) {
		const table = tableFromIPC(stream);
		parts.set(table.schema.metadata.get(PART_KEY) ?? '', new Rows(table));
	}
	return parts;
}

/** The distinct buffers a table's columns lie on, every child and dictionary included. */
function buffersOf(table: Table): Set<ArrayBufferLike> {
	const out = new Set<ArrayBufferLike>();
	// A batch with no rows may be arrow-js's placeholder for a stream with no record batch, whose nested columns carry
	// no child data and hold no buffer.
	const visit = (
		data:
			| {
					values?: ArrayBufferView | null;
					nullBitmap?: ArrayBufferView | null;
					valueOffsets?: ArrayBufferView | null;
					typeIds?: ArrayBufferView | null;
					children: readonly unknown[];
					dictionary?: { data: readonly unknown[] } | null;
			  }
			| null
			| undefined,
	): void => {
		if (data == null) return;
		for (const view of [data.values, data.nullBitmap, data.valueOffsets, data.typeIds])
			if (view && view.byteLength > 0) out.add(view.buffer);
		for (const child of data.children) visit(child as Parameters<typeof visit>[0]);
		for (const chunk of data.dictionary?.data ?? []) visit(chunk as Parameters<typeof visit>[0]);
	};
	for (const batch of table.batches) visit(batch.data as unknown as Parameters<typeof visit>[0]);
	return out;
}

/** The text of a table's `id` column, one per row (null for a null id). */
function idsOf(table: Table): (string | null)[] {
	const column = table.getChild('id');
	const out: (string | null)[] = Array.from({ length: table.numRows }, () => null);
	if (!column) return out;
	for (let i = 0; i < out.length; i++) {
		const value: unknown = column.get(i);
		out[i] = value === null || value === undefined ? null : String(value);
	}
	return out;
}

/**
 * A task's label layer moved to a later revision: the rows of `base` as they stand, each row `changes` holds by id in
 * its place, the rows `deleted` names gone, and the rows `changes` adds after the rest, in the order it holds them (the
 * order the annotator keeps a draft's shapes in: a save edits a shape where it is and appends a new one). No row is
 * copied: the result's batches are slices of the two tables.
 */
export function mergeLayer(base: Table, changes: Table, deleted: ReadonlySet<string>): Table {
	const changedAt = new Map<string, number>();
	idsOf(changes).forEach((id, row) => {
		if (id !== null) changedAt.set(id, row);
	});
	const batches: RecordBatch[] = [];
	const take = (table: Table, from: number, to: number): void => {
		if (to > from) batches.push(...table.slice(from, to).batches);
	};
	const held = new Set<string>();
	let run = 0;
	const baseIds = idsOf(base);
	baseIds.forEach((id, row) => {
		const replaced = id === null ? undefined : changedAt.get(id);
		if (id === null || (replaced === undefined && !deleted.has(id))) return;
		take(base, run, row);
		run = row + 1;
		held.add(id);
		if (replaced !== undefined && !deleted.has(id)) take(changes, replaced, replaced + 1);
	});
	take(base, run, base.numRows);
	let added = -1;
	idsOf(changes).forEach((id, row) => {
		const isNew = id !== null && !held.has(id) && !deleted.has(id);
		if (isNew && added < 0) added = row;
		if (!isNew && added >= 0) {
			take(changes, added, row);
			added = -1;
		}
	});
	if (added >= 0) take(changes, added, changes.numRows);
	return new Table(base.schema, batches);
}

/** One answer held in the store. */
export class Entry {
	readonly key: string;
	readonly kind: string;
	readonly address: string;
	/** The answer's `ETag`, or a label layer's revision; null for an answer that carries none (a POST's). */
	readonly version: string | null;
	readonly parts: ReadonlyMap<string, Rows>;
	/** The distinct buffers its batches lie on. */
	readonly buffers: ReadonlySet<ArrayBufferLike>;
	/** Bytes of what was derived from it and kept with it (typed arrays a canvas uploads from). */
	derivedBytes = 0;
	holds = 0;
	superseded = false;
	/** The lapse of the claim its admission made, while no view has held it since: the claim counts as a hold. */
	claim: ReturnType<typeof setTimeout> | null = null;
	readonly #derived = new Map<string, unknown>();
	readonly #store: ArrowStore;

	constructor(
		store: ArrowStore,
		kind: string,
		address: string,
		version: string | null,
		key: string,
		parts: Map<string, Rows>,
	) {
		this.#store = store;
		this.kind = kind;
		this.address = address;
		this.version = version;
		this.key = key;
		this.parts = parts;
		const buffers = new Set<ArrayBufferLike>();
		for (const rows of parts.values()) for (const b of buffersOf(rows.table)) buffers.add(b);
		this.buffers = buffers;
	}

	/** The answer's one table (its first, where it holds several), or an empty one. */
	get rows(): Rows {
		return this.parts.values().next().value ?? Rows.empty();
	}

	/** One part of a several-table answer, or null where it holds none by that name. */
	part(name: string): Rows | null {
		return this.parts.get(name) ?? null;
	}

	/**
	 * What `make` derives from this entry, made once and kept with it, so every view of the entry gets the same value.
	 * `size` gives the bytes the value holds beyond the entry's own buffers (a typed array copied out of a column), which
	 * the store counts with the entry.
	 */
	derive<T>(name: string, make: (entry: Entry) => T, size?: (value: T) => number): T {
		if (this.#derived.has(name)) return this.#derived.get(name) as T;
		const value = make(this);
		this.#derived.set(name, value);
		this.#store.adopt(this, value, size?.(value) ?? 0);
		return value;
	}
}

/** What the store holds now. */
export interface StoreStats {
	budget: number;
	bytes: number;
	entries: number;
	held: number;
	evictions: number;
	/** How many answers it decoded since the page started: an answer under a version it holds is not decoded again. */
	decodes: number;
	/** How many entries of each kind. */
	kinds: Record<string, number>;
	/** How many entries of each kind a view holds (a kind none holds is absent). */
	heldKinds: Record<string, number>;
}

/** What a listener hears: an entry gone (evicted past the budget, superseded and let go, or cleared). */
export type StoreEvent = { gone: Entry; evicted: boolean };

/** The page's store of Arrow answers. */
export class ArrowStore {
	#budget: number;
	/** In order of last use, oldest first. */
	readonly #entries = new Map<string, Entry>();
	/** The newest version of each kind and address. */
	readonly #latest = new Map<string, Entry>();
	/** How many entries lie on each buffer. */
	readonly #buffers = new Map<ArrayBufferLike, number>();
	/** Which entry made each value it handed out: an answer's parts and rows, and what was derived from it. */
	#owners = new WeakMap<object, Entry>();
	#bytes = 0;
	#evictions = 0;
	#decodes = 0;
	#unversioned = 0;
	readonly #listeners = new Set<(event: StoreEvent) => void>();

	constructor(budget: number = DEFAULT_BUDGET) {
		this.#budget = budget;
	}

	get budget(): number {
		return this.#budget;
	}

	set budget(bytes: number) {
		this.#budget = bytes;
		this.#evict(null);
	}

	stats(): StoreStats {
		let held = 0;
		const kinds: Record<string, number> = {};
		const heldKinds: Record<string, number> = {};
		for (const entry of this.#entries.values()) {
			if (entry.holds > 0) {
				held += 1;
				heldKinds[entry.kind] = (heldKinds[entry.kind] ?? 0) + 1;
			}
			kinds[entry.kind] = (kinds[entry.kind] ?? 0) + 1;
		}
		return {
			budget: this.#budget,
			bytes: this.#bytes,
			entries: this.#entries.size,
			held,
			evictions: this.#evictions,
			decodes: this.#decodes,
			kinds,
			heldKinds,
		};
	}

	/** Hear of every entry that goes. */
	listen(listener: (event: StoreEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** The entry that made `value` (an answer's parts or rows, or what was derived from it), while the store holds it. */
	entryOf(value: unknown): Entry | null {
		if (typeof value !== 'object' || value === null) return null;
		const entry = this.#owners.get(value);
		return entry && this.#entries.get(entry.key) === entry ? entry : null;
	}

	/** The newest version the store holds of `kind` at `address`, or null. */
	latest(kind: string, address: string): Entry | null {
		const entry = this.#latest.get(`${kind} ${address}`) ?? null;
		if (entry) this.#touch(entry);
		return entry;
	}

	/**
	 * The answer `bytes` (one response's body) as an entry: the one held already when the same kind, address and version
	 * is, else decoded and kept. A version that is null makes every answer an entry of its own.
	 */
	admit(kind: string, address: string, version: string | null, bytes: Uint8Array): Entry {
		const key = this.#key(kind, address, version);
		const held = this.#entries.get(key);
		if (held) {
			this.#touch(held);
			return this.#claim(held);
		}
		this.#decodes += 1;
		return this.#claim(this.#keep(new Entry(this, kind, address, version, key, partsOf(bytes))));
	}

	/**
	 * A task's label layer moved from `base` to `revision`: `changes` (the body of the rows that changed since `base`'s
	 * revision, the ids gone since it in its metadata's `deleted`, a JSON list) put over it by id ({@link mergeLayer}).
	 * The base is not read again. Past {@link LAYER_BATCHES} batches the layer is written afresh into one body, so a long
	 * session of saves does not keep every replaced row's body alive. `judge` sees the decoded changes before they are
	 * put over the base, whose schema the merged layer keeps, and throws to refuse them.
	 */
	moveLayer(
		base: Entry,
		revision: number,
		changes: Uint8Array,
		judge: (changed: Table) => void = () => {},
	): Entry {
		const version = String(revision);
		const key = this.#key(base.kind, base.address, version);
		const held = this.#entries.get(key);
		if (held) {
			this.#touch(held);
			return this.#claim(held);
		}
		this.#decodes += 1;
		const update = streamsOf(changes)[0];
		const changed = update === undefined ? new Table(base.rows.table.schema) : tableFromIPC(update);
		judge(changed);
		const deleted: unknown = JSON.parse(changed.schema.metadata.get(DELETED_KEY) ?? '[]');
		if (!Array.isArray(deleted) || !deleted.every((id) => typeof id === 'string'))
			throw new TypeError(`a layer's changes name the ids gone in ${DELETED_KEY}, a list of text`);
		let table = mergeLayer(base.rows.table, changed, new Set(deleted));
		if (table.batches.length > LAYER_BATCHES) table = tableFromIPC(tableToIPC(table, 'stream'));
		const parts = new Map([['', new Rows(table)]]);
		return this.#claim(this.#keep(new Entry(this, base.kind, base.address, version, key, parts)));
	}

	/** Hold `entry` while a view shows it; the answer releases the hold (once, however often it is called). The first hold
	 *  after an admission takes over the admission's claim rather than adding to it. */
	hold(entry: Entry): () => void {
		if (entry.claim !== null) {
			clearTimeout(entry.claim);
			entry.claim = null;
		} else entry.holds += 1;
		this.#touch(entry);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#unhold(entry);
		};
	}

	/** Claim `entry` for the reader it is being handed to, so no admission evicts it before that reader holds it: renewed
	 *  on a reused entry, and lapsing after {@link CLAIM_MS} when no hold took it over. */
	#claim(entry: Entry): Entry {
		if (entry.claim !== null) clearTimeout(entry.claim);
		else entry.holds += 1;
		entry.claim = setTimeout(() => {
			entry.claim = null;
			this.#unhold(entry);
		}, CLAIM_MS);
		return entry;
	}

	#unhold(entry: Entry): void {
		entry.holds -= 1;
		if (entry.holds > 0 || this.#entries.get(entry.key) !== entry) return;
		if (entry.superseded) this.#drop(entry, false);
		else this.#evict(null);
	}

	/** Forget everything: sign-out. A view still showing an answer keeps its own reference; the store keeps nothing. */
	clear(): void {
		for (const entry of this.#entries.values()) this.#drop(entry, false);
		this.#owners = new WeakMap();
	}

	/** Count `value`, derived from `entry`, with it. */
	adopt(entry: Entry, value: unknown, bytes: number): void {
		if (typeof value === 'object' && value !== null) this.#owners.set(value, entry);
		if (bytes <= 0) return;
		entry.derivedBytes += bytes;
		if (this.#entries.get(entry.key) === entry) {
			this.#bytes += bytes;
			this.#evict(entry);
		}
	}

	#key(kind: string, address: string, version: string | null): string {
		return `${kind} ${address} @${version ?? `#${++this.#unversioned}`}`;
	}

	#touch(entry: Entry): void {
		if (this.#entries.get(entry.key) !== entry) return;
		this.#entries.delete(entry.key);
		this.#entries.set(entry.key, entry);
	}

	#keep(entry: Entry): Entry {
		this.#entries.set(entry.key, entry);
		for (const buffer of entry.buffers) {
			const refs = this.#buffers.get(buffer) ?? 0;
			if (refs === 0) this.#bytes += buffer.byteLength;
			this.#buffers.set(buffer, refs + 1);
		}
		this.#bytes += entry.derivedBytes;
		this.#owners.set(entry.parts, entry);
		for (const rows of entry.parts.values()) this.#owners.set(rows, entry);
		const address = `${entry.kind} ${entry.address}`;
		const older = this.#latest.get(address);
		this.#latest.set(address, entry);
		if (older && older !== entry) {
			older.superseded = true;
			if (older.holds === 0) this.#drop(older, false);
		}
		this.#evict(entry);
		return entry;
	}

	/** Evict entries no view holds or is about to (an admission's claim, {@link CLAIM_MS}), least recently used first,
	 *  until the store is within its budget; `spare` is the entry just made, not yet claimed. */
	#evict(spare: Entry | null): void {
		if (this.#bytes <= this.#budget) return;
		// A Map's iteration visits each entry not deleted before it is reached, so dropping as it goes is sound.
		for (const entry of this.#entries.values()) {
			if (this.#bytes <= this.#budget) return;
			if (entry.holds > 0 || entry === spare) continue;
			this.#drop(entry, true);
		}
	}

	#drop(entry: Entry, evicted: boolean): void {
		if (this.#entries.get(entry.key) !== entry) return;
		this.#entries.delete(entry.key);
		if (entry.claim !== null) {
			clearTimeout(entry.claim);
			entry.claim = null;
		}
		const address = `${entry.kind} ${entry.address}`;
		if (this.#latest.get(address) === entry) this.#latest.delete(address);
		for (const buffer of entry.buffers) {
			const refs = (this.#buffers.get(buffer) ?? 1) - 1;
			if (refs > 0) this.#buffers.set(buffer, refs);
			else {
				this.#buffers.delete(buffer);
				this.#bytes -= buffer.byteLength;
			}
		}
		this.#bytes -= entry.derivedBytes;
		if (evicted) this.#evictions += 1;
		for (const listener of this.#listeners) listener({ gone: entry, evicted });
	}
}

/** The page's one store. */
export const store = new ArrowStore();
