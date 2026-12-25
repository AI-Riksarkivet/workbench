import {
	expect,
	test as base,
	type Browser,
	type BrowserContext,
	type ConsoleMessage,
	type Page,
} from '@playwright/test';
import type { LakehouseCall } from './mock-lakehouse';
import type { MockIdentity } from './mock-oidc';
import { EDGE } from './ports';

/**
 * The console warnings a test may leave anywhere, each with why it cannot be removed. Every other warning, every console
 * error and every uncaught error fails the test that left it, as a violation of the content security policy does where
 * a spec watches for one. An error a test provokes on purpose is allowed in that test alone (`consoleGuard.allow`).
 */
const ALLOWED_WARNINGS: readonly { text: RegExp; why: string; project?: string }[] = [
	{
		text: /^No available adapters\.$/,
		project: 'no-webgpu',
		why:
			'Chromium, when `navigator.gpu.requestAdapter()` answers null: the `no-webgpu` project is a browser with no ' +
			'adapter on purpose, and asking for one is how the app finds it must show the unsupported page',
	},
];

/** What a test's console must not show, and how a test widens it. */
export interface ConsoleGuard {
	/** Watch a context the guard cannot see by itself: one of a browser the test launched. */
	watch(context: BrowserContext): void;
	/**
	 * Allow, in this test alone, the browser's console error for a response the test provokes on purpose: `status` is
	 * the HTTP status, or the network failure (`ERR_FAILED` for a request the test aborts), `url` where it was sent.
	 */
	allowRefusal(status: number | string, url: RegExp, why: string): void;
	/** Allow, in this test alone, an uncaught error the test provokes on purpose: `message` matches it, or, for a thrown
	 *  value that is not an `Error` (SvelteKit's own error of a root layout's load), `null`. */
	allowUncaught(message: RegExp | null, why: string): void;
}

interface Allowed {
	match: (kind: 'error' | 'uncaught', text: string, url: string) => boolean;
}

function said(why: string): void {
	if (why.trim() === '') throw new Error('an allowed console error says why it is provoked');
}

/**
 * The suite's `test`: every page is drawn with deterministic coverage, and every test fails, after its own assertions passed, on a console warning or error or an uncaught
 * error left by any page of its own context, of a context it opened, or of one it handed to `consoleGuard.watch`.
 */
export const test = base.extend<{ consoleGuard: ConsoleGuard; deterministicCoverage: void }>({
	// A test's routes (a stand-in's answers, `recording.ts`) finish the requests they are answering before the context
	// closes: a page reads again behind what it shows (on arrival, on a return to it), and a test whose last assertion
	// passed on what was shown would otherwise end while a handler still reads the answer it is rewriting, which the
	// closing context disposes under it ("Response has been disposed"). Every route of the context and of each of its
	// pages waits for its running handlers; requests that arrive after go to the services as they are.
	context: async ({ context }, use) => {
		await use(context);
		await Promise.all([
			context.unrouteAll({ behavior: 'wait' }),
			...context.pages().map((open) => open.unrouteAll({ behavior: 'wait' })),
		]);
	},
	// The suite's screenshots read what a canvas drew, so every page is drawn with the deterministic-coverage switch on
	// (`docs/design/renderer.md` §6.1 item 9, `#lib/gpu/core/host.ts`): an analytic edge is drawn hard, the same on
	// every adapter, rather than feathered by the adapter's own rounding.
	deterministicCoverage: [
		async ({ context }, use) => {
			await context.addInitScript(() =>
				Object.assign(globalThis, { __workbenchDeterministicCoverage: true }),
			);
			await use();
		},
		{ auto: true },
	],
	consoleGuard: [
		async ({ context, browser }, use, testInfo) => {
			const project = testInfo.project.name;
			const seen: string[] = [];
			const allowed: Allowed[] = [];
			const isAllowed = (kind: 'error' | 'uncaught', text: string, url: string): boolean =>
				allowed.some((allow) => allow.match(kind, text, url));
			const watch = (watched: BrowserContext): void => {
				watched.on('console', (message: ConsoleMessage) => {
					const kind = message.type();
					if (kind !== 'warning' && kind !== 'error') return;
					const text = message.text();
					const { url, lineNumber } = message.location();
					const ok =
						kind === 'warning'
							? ALLOWED_WARNINGS.some(
									(allow) =>
										allow.text.test(text) &&
										(allow.project === undefined || allow.project === project),
								)
							: isAllowed('error', text, url);
					if (!ok) seen.push(`${kind}: ${text}${url ? ` (${url}:${lineNumber})` : ''}`);
				});
				watched.on('weberror', (failure) => {
					const error = failure.error();
					// A thrown value that is not an Error reaches here with no name and no stack.
					const text = error.name === '' && !error.stack ? '' : error.message;
					if (!isAllowed('uncaught', text, ''))
						seen.push(`uncaught: ${error.stack || error.message}`);
				});
			};
			watch(context);
			// A context a test opens itself (another person, a fresh session) is watched as its own is.
			const newContext = browser.newContext.bind(browser);
			const watching: Browser['newContext'] = async (options) => {
				const opened = await newContext(options);
				watch(opened);
				return opened;
			};
			browser.newContext = watching;
			try {
				await use({
					watch,
					allowRefusal: (status, url, why) => {
						said(why);
						const answer =
							typeof status === 'number'
								? `the server responded with a status of ${status} `
								: `net::${status}`;
						allowed.push({
							match: (kind, text, at) =>
								kind === 'error' &&
								text.startsWith('Failed to load resource: ') &&
								text.includes(answer) &&
								url.test(at),
						});
					},
					allowUncaught: (message, why) => {
						said(why);
						allowed.push({
							match: (kind, text) =>
								kind === 'uncaught' && (message === null ? text === '' : message.test(text)),
						});
					},
				});
			} finally {
				browser.newContext = newContext;
			}
			expect(seen, 'console warnings and errors').toEqual([]);
		},
		{ auto: true },
	],
});

export { expect };

/** A person to sign in as, unique to the spec that asks, so the mock services' ledger of one spec's
 *  calls is that spec's alone. */
export function person(name: string): MockIdentity {
	const sub = `user:${name.toLowerCase()}-${crypto.randomUUID().slice(0, 8)}`;
	return { sub, name, email: `${name.toLowerCase()}@example.com` };
}

/** Tell the mock issuer who signs in: the app's real PKCE and DPoP round trip does the rest. */
export async function signIn(context: BrowserContext, who: MockIdentity): Promise<void> {
	await context.addCookies([
		{ name: 'mock_oidc_identity', value: encodeURIComponent(JSON.stringify(who)), url: EDGE },
	]);
}

/** Collect every CSP violation the page reports, from before its first script runs. */
export async function watchCsp(page: Page): Promise<() => Promise<string[]>> {
	await page.addInitScript(() => {
		const seen: string[] = [];
		(window as unknown as { __csp: string[] }).__csp = seen;
		document.addEventListener('securitypolicyviolation', (event) => {
			seen.push(`${event.violatedDirective} ${event.blockedURI}`);
		});
	});
	return () => page.evaluate(() => (window as unknown as { __csp: string[] }).__csp ?? []);
}

/** What the mock services recorded for one person. */
export interface Call {
	service: string;
	method: string;
	path: string;
	/** The query string the call carried, as the viewer recorded it. */
	query?: string;
	status: number;
	refused?: string;
	/** The items a signing request named, `<role>:<doc>:<keys>` each (the reels' frames). */
	items?: string[];
}

export async function callsOf(page: Page, who: MockIdentity): Promise<Call[]> {
	const res = await page.request.get(
		`${EDGE}/api/viewer/__calls?sub=${encodeURIComponent(who.sub)}`,
	);
	return (await res.json()) as Call[];
}

/** What the lakehouse's door admitted for one person (`mock-lakehouse.ts`). */
export async function lakehouseOf(page: Page, who: MockIdentity): Promise<LakehouseCall[]> {
	const res = await page.request.get(
		`${EDGE}/api/viewer/__lakehouse?sub=${encodeURIComponent(who.sub)}`,
	);
	return (await res.json()) as LakehouseCall[];
}

/** The grants the issuer gave one person, in order (`mock-oidc.ts`). */
export async function grantsOf(page: Page, who: MockIdentity): Promise<string[]> {
	const res = await page.request.get(`${EDGE}/oidc/__grants?sub=${encodeURIComponent(who.sub)}`);
	return (await res.json()) as string[];
}

/** Wait until the page has risen into its place, which it does once a document (`app-shell.svelte`'s `contentEnter`): a
 *  place read off the page before that is a few pixels from where the same thing then stands. */
export const entered = (page: Page): Promise<void> =>
	expect(page.locator('.content-enter')).toHaveCSS('transform', 'none');

/** Resolve once the page has run `n` more animation frames: what a pointer move or an answer leads to in the next
 *  frame (a hover's pick, a render of state the answer set) has happened by then. */
export async function animationFrames(page: Page, n: number): Promise<void> {
	await page.evaluate(
		(count) =>
			new Promise<void>((done) => {
				const each = (left: number): void => {
					if (left === 0) done();
					else requestAnimationFrame(() => each(left - 1));
				};
				each(count);
			}),
		n,
	);
}

/** Let the page's clock run `ms` (its timers firing in turn) while its wall clock stays the spec's own: a DPoP proof
 *  names the page's time, which the services refuse more than a minute from theirs (`e2e/dpop.ts`). */
export async function wait(page: Page, ms: number): Promise<void> {
	for (let left = ms; left > 0; left -= 10_000) {
		await page.clock.fastForward(Math.min(10_000, left));
		await page.clock.setSystemTime(Date.now());
	}
}

/** Have the read of `url` that `ask` makes take `ms` by the page's clock, which the test has installed. */
export async function slowly(
	page: Page,
	url: RegExp,
	ms: number,
	ask: () => Promise<void>,
): Promise<void> {
	const held = Promise.withResolvers<void>();
	await page.route(
		url,
		async (route) => {
			await held.promise;
			await route.continue();
		},
		{ times: 1 },
	);
	const asked = page.waitForRequest(url);
	await ask();
	await asked;
	await wait(page, ms);
	held.resolve();
}
