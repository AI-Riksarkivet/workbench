/**
 * The publishes of labels shown on a dataset's items, as the Player's Labels control works them: which are on (two at
 * most, named in the address and in a saved view), the list of those the reader may read, and the count of labels whose
 * item is gone, made only when a person asks. A module, since the dock mounts the Player afresh when it moves.
 *
 * Nothing is asked until the control is opened or something is on: a dataset nobody looks at the labels of costs no call.
 */
import {
	countGone,
	itemLabels,
	publishedLabels,
	type GoneLabels,
	type Publish,
	type PublishListing,
} from '#lib/api/labels.api.ts';
import { CANCELLED } from '#lib/api/read-log.svelte.ts';
import { classColours } from '#lib/labels/class-colours.ts';
import { drawnLabels, nameBeside, publishName, type DrawnLabels } from './drawn-labels.ts';
import { MOST_SHOWN } from './published-labels.ts';

/** A count of a publish's labels whose item is gone: under way, made, or refused. */
export type GoneCount =
	| { state: 'counting'; stop: AbortController }
	| { state: 'made'; report: GoneLabels }
	| { state: 'failed'; detail: string };

class Labels {
	#dataset = $state<string | null>(null);
	#ids = $state.raw<readonly string[]>([]);
	#listing = $state.raw<PublishListing | null>(null);
	#failure = $state.raw<string | null>(null);
	#asking = $state(false);
	#counts = $state.raw<ReadonlyMap<string, GoneCount>>(new Map());
	/** The labels met of each publish that its project declares no class for, in the order met: each keeps its colour while
	 *  the dataset is open. */
	#undeclared = new Map<string, string[]>();
	#round = 0;

	#open(dataset: string): void {
		if (this.#dataset === dataset) return;
		for (const count of this.#counts.values())
			if (count.state === 'counting') count.stop.abort(CANCELLED);
		this.#dataset = dataset;
		this.#ids = [];
		this.#listing = null;
		this.#failure = null;
		this.#asking = false;
		this.#counts = new Map();
		this.#undeclared = new Map();
		this.#round += 1;
	}

	/** The ids of the publishes shown on `dataset`'s items. */
	shown(dataset: string): readonly string[] {
		return this.#dataset === dataset ? this.#ids : [];
	}

	/** Show the publishes `ids` on `dataset`'s items: an address's or a saved view's. */
	show(dataset: string, ids: readonly string[]): void {
		this.#open(dataset);
		this.#ids = ids.slice(0, MOST_SHOWN);
		if (this.#ids.some((id) => this.publish(id) === null)) void this.ask(dataset);
	}

	toggle(dataset: string, id: string): void {
		this.#open(dataset);
		if (this.#ids.includes(id)) this.#ids = this.#ids.filter((other) => other !== id);
		else if (this.#ids.length < MOST_SHOWN) this.#ids = [...this.#ids, id];
	}

	listing(dataset: string): PublishListing | null {
		return this.#dataset === dataset ? this.#listing : null;
	}
	failure(dataset: string): string | null {
		return this.#dataset === dataset ? this.#failure : null;
	}
	asking(dataset: string): boolean {
		return this.#dataset === dataset && this.#asking;
	}

	publish(id: string): Publish | null {
		return this.#listing?.publishes.find((publish) => publish.publish_id === id) ?? null;
	}

	/** Read the list of `dataset`'s publishes, those shown among them; the list already held stands until it answers. */
	async ask(dataset: string): Promise<void> {
		this.#open(dataset);
		const round = (this.#round += 1);
		this.#asking = true;
		const answer = await publishedLabels(dataset, this.#ids);
		if (round !== this.#round) return;
		this.#asking = false;
		this.#failure = answer.ok ? null : answer.detail;
		if (answer.ok) this.#listing = answer.data;
	}

	count(id: string): GoneCount | null {
		return this.#counts.get(id) ?? null;
	}

	/** Count the labels of `publish` whose item `dataset` holds no more, until it is stopped. */
	async countGone(dataset: string, publish: Publish): Promise<void> {
		const run: GoneCount = { state: 'counting', stop: new AbortController() };
		this.#set(publish.publish_id, run);
		const answer = await countGone(dataset, publish, run.stop.signal);
		if (this.#counts.get(publish.publish_id) !== run) return;
		this.#set(
			publish.publish_id,
			answer.ok
				? { state: 'made', report: answer.data }
				: { state: 'failed', detail: answer.detail },
		);
	}

	stopCounting(id: string): void {
		const count = this.#counts.get(id);
		if (count?.state !== 'counting') return;
		count.stop.abort(CANCELLED);
		this.#set(id, null);
	}

	#set(id: string, count: GoneCount | null): void {
		const next = new Map(this.#counts);
		if (count === null) next.delete(id);
		else next.set(id, count);
		this.#counts = next;
	}

	/** The colours of `publish`'s classes, as its project draws them, and of the labels `met` that it declares no class
	 *  for (a project may name none). */
	coloursOf({ publish_id: id, classes }: Publish, met: readonly string[]): Map<string, string> {
		const names = new Set(classes.map((c) => c.name));
		const others = this.#undeclared.get(id) ?? [];
		for (const name of met.toSorted())
			if (name !== '' && !names.has(name) && !others.includes(name)) others.push(name);
		this.#undeclared.set(id, others);
		return classColours([...classes, ...others.map((name) => ({ name, colour: null }))]);
	}
}

export const labels = new Labels();

/** How much of a publish's id names one the reader's list does not hold: as much as ends its table's name. */
const SHORT_ID = 12;

/** A publish that is on and not drawn: why, in words. */
export interface NotDrawn {
	id: string;
	/** Whose labels they are: a project's where the publish is known, else a publish by the start of its id. */
	name: string;
	why: string;
	/** Whether reading it again may help. */
	again: (() => void) | null;
}

export interface LabelsShown {
	/** Whether any publish is on. */
	readonly on: boolean;
	readonly drawn: readonly DrawnLabels[];
	readonly notDrawn: readonly NotDrawn[];
	readonly reading: boolean;
}

/** The labels shown on the item `asked` names: each publish that is on, read for it. Called while a component is set up;
 *  what it answers is reactive. */
export function labelsShown(
	asked: () => {
		dataset: string;
		key: readonly string[];
		search: string | null;
		document: boolean;
	} | null,
): LabelsShown {
	const item = $derived(asked());
	const reads = $derived.by(() => {
		if (item === null) return [];
		return labels.shown(item.dataset).map((id) => {
			const publish = labels.publish(id);
			return {
				id,
				publish,
				read:
					publish !== null && publish.undrawn === null
						? itemLabels({ ...item, key: [...item.key], table: publish.table, at: publish.at })
						: null,
			};
		});
	});
	const drawn = $derived.by(() => {
		const out: DrawnLabels[] = [];
		// Two are told apart where two can be drawn: one that is gone, or was refused, is beside no other.
		const drawable = reads.filter(({ read }) => read !== null && read.current?.ok !== false);
		for (const [i, { publish, read }] of drawable.entries()) {
			const answer = read?.current;
			// In their own order, whichever answers first: the first is the one drawn filled.
			if (publish === null || !answer?.ok) break;
			out.push(
				drawnLabels(
					publish,
					answer.data,
					{
						name: nameBeside(publish, drawable.find((_, j) => j !== i)?.publish ?? null),
						outlined: i > 0,
						people: labels.listing(item?.dataset ?? '')?.people ?? {},
					},
					(met) => labels.coloursOf(publish, met),
				),
			);
		}
		return out;
	});
	const notDrawn = $derived.by(() => {
		if (item === null) return [];
		const { dataset } = item;
		const out: NotDrawn[] = [];
		for (const { id, publish, read } of reads) {
			const name = publish ? publishName(publish) : `publish ${id.slice(0, SHORT_ID)}`;
			const failed = read?.current?.ok === false ? read.current : null;
			if (publish === null) {
				if (labels.asking(dataset)) continue;
				const failure = labels.failure(dataset);
				if (failure !== null)
					out.push({ id, name, why: failure, again: () => void labels.ask(dataset) });
				else if (labels.listing(dataset) !== null)
					out.push({ id, name, why: 'it is gone, or you may not read it', again: null });
			} else if (publish.undrawn !== null) {
				out.push({ id, name, why: publish.undrawn, again: null });
			} else if (failed !== null) {
				// The list first: a table made again since is at another version there, and one that is gone is not in it.
				const again = async (): Promise<void> => {
					await labels.ask(dataset);
					if (labels.publish(id)?.at === publish.at) await read?.refresh();
				};
				out.push({ id, name, why: failed.detail, again: () => void again() });
			}
		}
		return out;
	});
	return {
		get on() {
			return reads.length > 0;
		},
		get drawn() {
			return drawn;
		},
		get notDrawn() {
			return notDrawn;
		},
		get reading() {
			return (
				reads.some(({ read }) => read !== null && read.current === undefined && read.loading) ||
				(item !== null && labels.asking(item.dataset) && reads.some((r) => r.publish === null))
			);
		},
	};
}
