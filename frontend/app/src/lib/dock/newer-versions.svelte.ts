/**
 * Whether a dataset's tables have moved on past the versions the page reads them at: the dataset's latest versions,
 * asked as the reader (`GET /api/datasets/{id}/versions`, `datasetVersions`): once `FIRST_CHECK_MS` after the page
 * starts asking, then every `CHECK_MS` while the page is visible and again when the reader comes back to it, never
 * while the tab is hidden. One ask at a time; one that fails keeps what the last one answered and says why (`checked`),
 * and the next is asked at the next turn.
 *
 * A check is no read: the viewer answers `held` false, and no tables, for a dataset it does not hold open for the
 * reader (on the replica that answered, its sessions gone after minutes of only checks). A timed ask after the first
 * leaves it so and reads nothing. The first ask, and an ask on the reader's return to the page, their own act, read the
 * dataset's facts once instead (`factsNow`, which opens it again at its latest versions on whichever replica answers;
 * the page is not moved by it) and compare their versions, so a page just opened and a reader who comes back are told
 * either way.
 *
 * Why a first check soon after the page opens: the page's facts are the versions the viewer's open of the dataset holds
 * for the reader, which asks the catalog nothing (a dataset opened now is at its latest; one the viewer already held
 * may be behind, `docs/design/data-path.md` §6), so a page opened on a held dataset learns of a newer version from this
 * check. Five seconds: after the page's own opening reads (its facts, descriptor and first panels) have gone out, so
 * the check, two catalog calls a table on a lakehouse, never holds them up, and soon enough that a reader is told
 * before they settle into the page.
 *
 * Why two minutes: on a lakehouse each ask costs two catalog calls a table on the reader's token (a DescribeTable,
 * which proves the table at its name is the one the page opened, and a ListTableVersions; four tables asked at once, so
 * seven tables at 60 ms a call answered in about 340 ms against the suite's stand-in lakehouse,
 * `docs/design/data-path.md` §6), and it is one per open page, per reader: a hundred readers on five-table datasets
 * ask the catalog 1,000 times a minute at one ask a minute, half that at two. A pipeline writes a dataset minutes apart, and a reader who comes back to the page after being
 * away is told at once, so the two minutes are only the longest a reader looking at the page waits to be told. A local
 * table answers without reading an object while it has not changed.
 */
import { datasetVersions, factsNow } from '#lib/api/datasets.api.ts';
import type { TableAt } from '#lib/api/reading.ts';

/** How long after the page starts asking it asks the first time. */
const FIRST_CHECK_MS = 5_000;
/** How often a visible page asks after that. */
const CHECK_MS = 120_000;
/** A return to the page asks at once, unless an ask was made this recently (on the monotonic clock). */
const RETURN_GAP_MS = 10_000;

/** Each table at its latest version. */
export type LatestTables = Record<string, TableAt>;

/** What a check came to: when, and why it failed, where it did. */
export interface Checked {
	at: number;
	failed: string | null;
}

export class NewerVersions {
	/** The dataset's tables at their latest versions, as last answered; null until the first answer. */
	latest = $state.raw<LatestTables | null>(null);
	/** Whether a check is in flight. */
	checking = $state(false);
	/** What the last one came to; null until one has, and again once the page has moved. */
	checked = $state.raw<Checked | null>(null);
	#dataset: string;
	#timer: ReturnType<typeof setTimeout> | null = null;
	#askedAt = 0;
	/** When the page started asking, and whether it has asked since: until it has, the next ask is the first. */
	#startedAt = 0;
	#asked = false;
	/** Between `start` and its stop: an ask that answers after the page let go schedules no other. */
	#running = false;

	constructor(dataset: string) {
		this.#dataset = dataset;
	}

	/** Ask on the page's turn until the returned function is called. */
	start(): () => void {
		const returned = (): void => {
			if (document.visibilityState !== 'visible') {
				this.#stop();
				return;
			}
			if (performance.now() - this.#askedAt >= RETURN_GAP_MS) void this.#ask(true);
			else this.#schedule();
		};
		document.addEventListener('visibilitychange', returned);
		window.addEventListener('focus', returned);
		this.#running = true;
		this.#startedAt = this.#askedAt = performance.now();
		this.#schedule();
		return () => {
			this.#running = false;
			document.removeEventListener('visibilitychange', returned);
			window.removeEventListener('focus', returned);
			this.#stop();
		};
	}

	#stop(): void {
		if (this.#timer !== null) clearTimeout(this.#timer);
		this.#timer = null;
	}

	#schedule(): void {
		this.#stop();
		if (!this.#running || document.visibilityState !== 'visible') return;
		const wait = this.#asked
			? CHECK_MS
			: Math.max(0, FIRST_CHECK_MS - (performance.now() - this.#startedAt));
		this.#timer = setTimeout(() => void this.#ask(), wait);
	}

	/** Check at once, at the reader's word (the bar's "Check for newer versions"), as a return to the page checks; nothing while a check is
	 *  in flight. The page stays where it is: Refresh alone moves it. */
	checkNow(): Promise<void> {
		return this.#ask(true);
	}

	/** The page was read again at its tables' latest versions: what a check answered before is no news of it. */
	moved(): void {
		this.latest = null;
		this.checked = null;
	}

	/** `returned`: asked on the reader's return to the page, which, as the first check does, reads the facts where the
	 *  check is not held. */
	async #ask(returned = false): Promise<void> {
		if (this.checking) return;
		this.checking = true;
		const first = !this.#asked;
		this.#asked = true;
		this.#askedAt = performance.now();
		this.#stop();
		try {
			const answer = await datasetVersions(this.#dataset);
			if (!answer.ok) return this.#cameTo(answer.detail);
			if (answer.data.held) {
				this.latest = answer.data.tables;
				return this.#cameTo(null);
			}
			// The first check is the only thing that tells a page opened on an open the viewer held behind; where it is
			// held no more it reads the facts at the latest once, as a return does. A later timed one reads nothing.
			if (!returned && !first) return;
			const facts = await factsNow(this.#dataset);
			if (facts.ok) this.latest = facts.data.tables;
			this.#cameTo(facts.ok ? null : facts.detail);
		} finally {
			this.checking = false;
			this.#schedule();
		}
	}

	#cameTo(failed: string | null): void {
		this.checked = { at: Date.now(), failed };
	}
}
