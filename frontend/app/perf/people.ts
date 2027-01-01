// Many people at once, each signed in as themselves, asking the services what the app asks for them
// (`scripts/readings/people_readings.py`, `make people-readings`), in one of two visits:
//
//   - `read`: a dataset opened with its documents and its map, three searches in words, one item opened, the tables looked
//     at;
//   - `label`: a project opened, an item of it claimed and opened, its draft saved eight times, and
//     submitted; with `live`, the project's live updates open meanwhile, and what the canvas reads on them read. With
//     `watching`, so many more people only have the project's Items open, and read what that page does as the others work.
//
// Each request goes to the copy of its service with the fewest under way, as the gateway in front of them chooses, and is
// sent again as the app sends it when a copy answers 503 with a Retry-After (a read, at most 3 times). The plan is the
// JSON file the one argument names; what was asked and how long each step took is the JSON this prints.

interface Plan {
	visit: 'read' | 'label';
	dataset: string;
	tokens: string[];
	/** Over how many seconds people arrive. */
	arrive: number;
	seed: number;
	copies: Record<'viewer' | 'search' | 'annotator', string[]>;
	/** `read`: the versions every read names, the words searched for and the atlas's pieces. */
	at: string[];
	words: string[];
	pieces: { id: string; fragment: number; start: number; end: number }[];
	/** `label`: the project, and each person's own item of it. */
	project: string;
	items: { task: string; key: string }[];
	/** `label`: whether each follows the project's live updates, as the open canvas does. */
	live: boolean;
	/** `label`: those who only have the project's Items open meanwhile. */
	watching: string[];
}

interface Change {
	kind: string;
	task?: string;
	renewed?: boolean;
}

interface Asked {
	person: number;
	/** The copy that answered, and when it was asked, in ms since the reading began. */
	copy: string;
	at: number;
	door: string;
	status: number;
	ms: number;
	bytes: number;
	tries: number;
	/** What a refusal said, cut. */
	said?: string;
}

interface Step {
	step: string;
	ms: number;
	failed: number;
}

interface Answer {
	ok: boolean;
	body: ArrayBuffer;
	headers: Headers;
}

const MOST_TRIES = 3;
const MOST_WAIT_MS = 30_000;
const ANSWERED_WITHIN_MS = 180_000;

const began = performance.now();
const plan = (await Bun.file(process.argv[2] ?? '').json()) as Plan;
const asked: Asked[] = [];
const steps: Step[] = [];
const under = new Map<string, number>();

/** The copy with the fewest requests under way, one of them at random. */
function least(copies: string[]): string {
	const fewest = Math.min(...copies.map((copy) => under.get(copy) ?? 0));
	const free = copies.filter((copy) => (under.get(copy) ?? 0) === fewest);
	return free[Math.floor(Math.random() * free.length)] ?? '';
}

/** Numbers from 0 to 1 drawn from ``seed``, so every reading asks the same. */
function random(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

class Person {
	readonly rng: () => number;

	constructor(
		readonly n: number,
		readonly token: string,
	) {
		this.rng = random(plan.seed * 1000 + n);
	}

	async ask(
		service: keyof Plan['copies'],
		door: string,
		path: string,
		body?: object,
	): Promise<Answer> {
		const start = performance.now();
		for (let tries = 1; ; tries++) {
			const copy = least(plan.copies[service]);
			under.set(copy, (under.get(copy) ?? 0) + 1);
			let status = 0;
			let bytes = new ArrayBuffer(0);
			let headers = new Headers();
			try {
				const answer = await fetch(copy + path, {
					method: body === undefined ? 'GET' : 'POST',
					headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
					signal: AbortSignal.timeout(ANSWERED_WITHIN_MS),
				});
				bytes = await answer.arrayBuffer();
				({ status, headers } = answer);
			} catch {
				// No answer came: status 0 says so.
			} finally {
				under.set(copy, (under.get(copy) ?? 1) - 1);
			}
			const ms = performance.now() - start;
			const ok = status >= 200 && status < 300;
			asked.push({
				person: this.n,
				copy,
				at: start - began,
				door,
				status,
				ms,
				bytes: bytes.byteLength,
				tries,
				...(ok ? {} : { said: new TextDecoder().decode(bytes).slice(0, 400) }),
			});
			const wait = Number(headers.get('retry-after') ?? 0) * 1000;
			const again = status === 503 && body === undefined && wait > 0;
			if (!again || tries > MOST_TRIES || ms + wait > MOST_WAIT_MS)
				return { ok, body: bytes, headers };
			await Bun.sleep(wait);
		}
	}

	async step(name: string, work: () => Promise<Answer[]>): Promise<Answer[]> {
		const start = performance.now();
		const answers = await work();
		const failed = answers.filter((answer) => !answer.ok).length;
		steps.push({ step: name, ms: performance.now() - start, failed });
		return answers;
	}

	/** The 2 to 6 seconds a person looks at what they were shown. */
	think(): Promise<void> {
		return Bun.sleep(2000 + this.rng() * 4000);
	}

	pick<T>(from: T[]): T | undefined {
		return from[Math.floor(this.rng() * from.length)];
	}
}

const dataset = encodeURIComponent(plan.dataset);

async function reads(person: Person): Promise<void> {
	const at = plan.at.map((version) => `at=${encodeURIComponent(version)}`).join('&');
	const viewer = (door: string, path: string) => person.ask('viewer', door, path);
	const search = (name: string) =>
		person.step(name, async () => {
			const word = encodeURIComponent(person.pick(plan.words) ?? '');
			const path = `/api/search?dataset=${dataset}&q=${word}&n=100&mode=fts&${at}`;
			return [await person.ask('search', 'search', path)];
		});

	await person.step('list the datasets', async () => [await viewer('datasets', '/api/datasets')]);
	await person.step('open the dataset', async () => [
		await viewer('facts', `/api/datasets/${dataset}`),
		await viewer('descriptor', `/api/datasets/${dataset}/descriptor?${at}`),
		await viewer('documents', `/api/documents?page=1&per_page=24&dataset=${dataset}&${at}`),
	]);
	await person.step('draw the map', async () => {
		const space = `dataset=${dataset}&space=text&${at}`;
		const answers = [
			await viewer('atlas status', `/api/atlas/status?${space}`),
			await viewer('atlas list', `/api/atlas/points?${space}`),
		];
		const queue = [...plan.pieces];
		const take = async () => {
			for (let piece = queue.shift(); piece !== undefined; piece = queue.shift()) {
				const part = `fragment=${piece.fragment}&start=${piece.start}&end=${piece.end}`;
				answers.push(await viewer('atlas piece', `/api/atlas/points/${piece.id}?${part}&${space}`));
			}
		};
		// As many at once as a browser opens to one origin.
		await Promise.all(Array.from({ length: 6 }, take));
		return answers;
	});
	await person.think();
	await search('first search');
	await person.think();
	await search('later search');
	await person.think();
	await person.step('open an item', async () => {
		const doc = Math.floor(person.rng() * 1000);
		const list = await viewer(
			'item list',
			`/api/doc-chunks?key=doc-${doc}&dataset=${dataset}&${at}`,
		);
		const piece = /[0-9a-f]{32}/.exec(new TextDecoder('latin1').decode(list.body))?.[0];
		if (!list.ok || piece === undefined) return [list];
		const part = `fragment=0&start=${doc * 1000}&end=${(doc + 1) * 1000}`;
		const rows = `/api/doc-chunks/${piece}?key=doc-${doc}&dataset=${dataset}&${part}&${at}`;
		return [list, await viewer('item rows', rows)];
	});
	await person.think();
	await search('later search');
	await person.think();
	await person.step('look at the tables', async () => [
		await viewer('schema', `/api/datasets/${dataset}/schema?${at}`),
	]);
}

const SAVES = 8;
/** What the live streams came to: how many were opened and ended, and the frames they carried. */
const live = { streams: 0, ended: 0, frames: 0, resyncs: 0 };
/** The app gathers a burst of changes: this long after the last of them, and never longer than this after the first. */
const QUIET_MS = 250;
const MOST_MS = 1_000;

/** Follow the project's live updates as the app's feed does until the answer is called: ``read`` is called after each
 *  burst with the changes of it that ``concern`` the page, or with null where the whole page is to be read again. */
function follow(
	person: Person,
	concerns: (change: Change) => boolean,
	read: (changes: Change[] | null) => void,
): () => void {
	const left = new AbortController();
	let quiet: ReturnType<typeof setTimeout> | undefined;
	let most: ReturnType<typeof setTimeout> | undefined;
	let whole = false;
	let changes: Change[] = [];
	const now = () => {
		clearTimeout(quiet);
		clearTimeout(most);
		quiet = most = undefined;
		if (!left.signal.aborted) read(whole ? null : changes);
		whole = false;
		changes = [];
	};
	const told = (frame: string) => {
		const resync = frame.startsWith('event: resync');
		if (!resync && !frame.startsWith('event: change')) return;
		live.frames += 1;
		if (resync) live.resyncs += 1;
		if (!resync) {
			const change = JSON.parse(frame.slice(frame.indexOf('data: ') + 6)) as Change;
			if (change.kind === 'items') whole = true;
			else if (change.renewed || !concerns(change)) return;
			changes.push(change);
		} else whole = true;
		clearTimeout(quiet);
		quiet = setTimeout(now, QUIET_MS);
		most ??= setTimeout(now, MOST_MS);
	};
	const copies = plan.copies.annotator;
	void (async () => {
		while (!left.signal.aborted) {
			try {
				const answer = await fetch(
					`${copies[person.n % copies.length]}/projects/${plan.project}/live`,
					{
						headers: { authorization: `Bearer ${person.token}`, accept: 'text/event-stream' },
						signal: left.signal,
					},
				);
				if (answer.ok && answer.body) {
					live.streams += 1;
					const text = new TextDecoder();
					let rest = '';
					for await (const chunk of answer.body) {
						const frames = (rest + text.decode(chunk, { stream: true })).split('\n\n');
						rest = frames.pop() ?? '';
						frames.forEach(told);
					}
					live.ended += 1;
				}
			} catch {
				if (!left.signal.aborted) live.ended += 1;
			}
			if (!left.signal.aborted) await Bun.sleep(1000);
		}
	})();
	return () => left.abort();
}

async function labels(person: Person): Promise<void> {
	const item = plan.items[person.n];
	if (item === undefined) throw new Error(`no item for person ${person.n}`);
	const annotator = (door: string, path: string, body?: object) =>
		person.ask('annotator', door, path, body);
	const work =
		`/api/annotations/${item.key.split('/').map(encodeURIComponent).join('/')}` +
		`?project=${plan.project}&task=${item.task}&dataset=${dataset}`;

	await person.step('open the project', async () =>
		Promise.all([
			annotator('project', `/projects/${plan.project}`),
			annotator('items', `/projects/${plan.project}/tasks?include=details&limit=50`),
		]),
	);
	await person.think();
	await person.step('claim an item', async () => [
		await annotator('claim', `/tasks/${item.task}/events`, { event: 'claim' }),
	]);
	const [, opened] = await person.step('open the item', async () =>
		Promise.all([annotator('task', `/tasks/${item.task}`), annotator('labels', work)]),
	);
	// The canvas steps through the reader's own claims, a page of them around the item.
	const mine = encodeURIComponent(`dex~person-${person.n}`);
	const walk =
		`/projects/${plan.project}/tasks?include=details&state=claimed&assignee=${mine}` +
		`&sort=item&limit=200&offset=0&around=${item.task}`;
	const named =
		`/projects/${plan.project}/tasks?include=details&state=claimed&assignee=${mine}` +
		`&sort=item&limit=200&offset=0&task=${item.task}`;
	const step = () => person.step('read the walk', async () => [await annotator('walk', walk)]);
	await step();
	const leave = plan.live
		? follow(
				person,
				// Of another person's item the open canvas reads nothing: its walk holds the reader's own claims, which are
				// the one item here.
				(change) => change.kind === 'task' && change.task === item.task,
				(changes) => {
					void annotator('task again', `/tasks/${item.task}`);
					void (changes === null ? step() : annotator('walk, its items', named));
				},
			)
		: () => {};
	let version = Number(opened?.headers.get('x-annotations-version') ?? 0);
	for (let save = 0; save < SAVES; save++) {
		await person.think();
		const region = {
			id: `r-${person.n}-${save}`,
			shape_type: 'bbox',
			label: 'heading',
			x: 40 * save,
			y: 40 * save,
			width: 120,
			height: 40,
		};
		const [saved] = await person.step('save the draft', async () => [
			await annotator('save', work, { inserts: [region], base_version: version }),
		]);
		if (saved?.ok)
			({ version } = JSON.parse(new TextDecoder().decode(saved.body)) as { version: number });
	}
	await person.think();
	await person.step('submit', async () => [
		await annotator('submit', `/tasks/${item.task}/events`, { event: 'submit' }),
	]);
	leave();
}

/** The project's Items open while the others work: the page of items, the project and its counts, then what the page reads
 *  of the changes (`routes/projects/[project]/+page.svelte`, `#lib/projects/live-list.ts`). */
async function watches(person: Person, done: Promise<unknown>): Promise<void> {
	const tasks = `/projects/${plan.project}/tasks`;
	const ask = (door: string, path: string) => person.ask('annotator', door, path);
	const page = `${tasks}?include=details&limit=50&offset=0`;
	const first = await ask('page: items', page);
	const { details, matched } = JSON.parse(new TextDecoder().decode(first.body)) as {
		details: { task_id: string }[];
		matched: number;
	};
	const shown = new Set(details.map(({ task_id }) => task_id));
	let took = 0;
	const counts = async () => {
		const start = performance.now();
		await Promise.all([
			ask('page: project', `/projects/${plan.project}`),
			ask('page: counts', `${tasks}?include=contributors&include=waiting&limit=25&offset=0`),
		]);
		took = performance.now() - start;
	};
	await counts();
	const stops: (() => void)[] = [];
	const seldom = (run: () => void, leastMs: () => number, waits: boolean) => {
		const wait = () => leastMs() * (0.75 + 0.5 * person.rng());
		let timer: ReturnType<typeof setTimeout> | undefined;
		let ran = -Infinity;
		stops.push(() => clearTimeout(timer));
		return () => {
			timer ??= setTimeout(
				() => {
					timer = undefined;
					ran = performance.now();
					run();
				},
				Math.max(0, ran + wait() - performance.now(), waits ? wait() : 0),
			);
		};
	};
	const beside = seldom(
		() => void counts(),
		() => Math.min(15_000, Math.max(2_000, 100 * took)),
		false,
	);
	const rest = seldom(
		() => void ask('page: items', page),
		() => 15_000,
		true,
	);
	// The items told of, one answer at a time, each followed by a rest ten times as long as it took (`LiveList`).
	const waiting = new Set<string>();
	let asking = false;
	let over = false;
	stops.push(() => (over = true));
	const named = async () => {
		if (asking) return;
		asking = true;
		while (waiting.size > 0 && !over) {
			const items = [...waiting].map((task) => `&task=${task}`).join('');
			waiting.clear();
			const start = performance.now();
			await ask('page: its items', page + items);
			await Bun.sleep(Math.min(5_000, 10 * (performance.now() - start)));
		}
		asking = false;
	};
	stops.push(
		follow(
			person,
			() => true,
			(changes) => {
				if (changes === null) {
					void ask('page: items', page);
					void counts();
					return;
				}
				beside();
				const moved = changes.filter(({ kind }) => kind === 'task');
				for (const { task } of moved) if (task && shown.has(task)) waiting.add(task);
				void named();
				if (moved.some(({ task }) => !shown.has(task ?? '')) && matched > shown.size) rest();
			},
		),
	);
	await done;
	for (const stop of stops) stop();
}

const visits = Promise.all(
	plan.tokens.map(async (token, n) => {
		const person = new Person(n, token);
		await Bun.sleep(person.rng() * plan.arrive * 1000);
		await (plan.visit === 'read' ? reads(person) : labels(person));
	}),
);
await Promise.all([
	visits,
	...(plan.watching ?? []).map(async (token, n) => {
		const person = new Person(plan.tokens.length + n, token);
		await Bun.sleep(person.rng() * plan.arrive * 1000);
		await watches(person, visits);
	}),
]);
console.log(JSON.stringify({ seconds: (performance.now() - began) / 1000, steps, asked, live }));
