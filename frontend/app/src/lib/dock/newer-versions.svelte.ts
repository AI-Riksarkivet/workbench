/**
 * Whether a dataset's tables have moved on past the versions the page reads them at: the dataset's latest versions,
 * asked as the reader (`GET /api/datasets/{id}/versions`, `datasetVersions`), every `CHECK_MS` while the page is
 * visible and again when the reader comes back to it, never while the tab is hidden. One ask at a time; one that fails
 * keeps what the last one answered, and the next is asked at the next turn.
 *
 * A check is no read: the viewer answers `held` false, and no tables, for a dataset it does not hold open for the
 * reader (on the replica that answered, its sessions gone after minutes of only checks). A timed ask leaves it so and
 * reads nothing. An ask on the reader's return to the page, their own act, reads the dataset's facts once instead
 * (`factsNow`, which opens it again on whichever replica answers; the page is not moved by it) and compares their
 * versions, so a reader who comes back is told at once either way.
 *
 * Why two minutes: on a lakehouse each ask costs two catalog calls a table on the reader's token (a DescribeTable,
 * which proves the table at its name is the one the page opened, and a ListTableVersions; measured against the suite's
 * stand-in lakehouse at about 13 ms a table on the loopback, `docs/design/data-path.md` §6), and it is one per open
 * page, per reader: a hundred readers on five-table datasets ask the catalog 1,000 times a minute at one ask a minute,
 * half that at two. A pipeline writes a dataset minutes apart, and a reader who comes back to the page after being
 * away is told at once, so the two minutes are only the longest a reader looking at the page waits to be told. A local
 * table answers without reading an object while it has not changed.
 */
import { datasetVersions, factsNow } from '#lib/api/datasets.api.ts';

/** How often a visible page asks. */
const CHECK_MS = 120_000;
/** A return to the page asks at once, unless an ask was made this recently (on the monotonic clock). */
const RETURN_GAP_MS = 10_000;

/** Each table at its latest version, and when that was committed where the check said (a facts read does not). */
export type LatestTables = Record<string, { version: number; committed_at: string | null }>;

export class NewerVersions {
	/** The dataset's tables at their latest versions, as last answered; null until the first answer. */
	latest = $state.raw<LatestTables | null>(null);
	#dataset: string;
	#timer: ReturnType<typeof setTimeout> | null = null;
	#asking = false;
	#askedAt = 0;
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
		this.#askedAt = performance.now();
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
		if (this.#running && document.visibilityState === 'visible')
			this.#timer = setTimeout(() => void this.#ask(), CHECK_MS);
	}

	/** `returned`: asked on the reader's return to the page, which may read the facts where the check is not held. */
	async #ask(returned = false): Promise<void> {
		if (this.#asking) return;
		this.#asking = true;
		this.#askedAt = performance.now();
		this.#stop();
		try {
			const answer = await datasetVersions(this.#dataset);
			if (!answer.ok) return;
			if (answer.data.held) {
				this.latest = answer.data.tables;
				return;
			}
			if (!returned) return;
			const facts = await factsNow(this.#dataset);
			if (facts.ok)
				this.latest = Object.fromEntries(
					Object.entries(facts.data.tables).map(([name, t]) => [
						name,
						{ version: t.version, committed_at: null },
					]),
				);
		} finally {
			this.#asking = false;
			this.#schedule();
		}
	}
}
