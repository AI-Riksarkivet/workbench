// A stand-in for the platform's Gateway: one origin that routes each service's public base to its
// service, rewriting the base to the service's root as a deployment's HTTPRoutes do, and everything
// else to the app's own static server, `serve.ts`, the very server the image ships, so its CSP and
// SPA fallback are what a browser meets. Two callers: the Playwright suite, against its mock services
// (`playwright.config.ts`), and the local stack, against the real ones (`scripts/local-stack.sh`).
// Bun-native on purpose: Bun's `node:http` emulation is not reliable under a Node HTTP proxy.
//
// Each upstream is told the browser's host (`x-forwarded-host`) and the base it was reached under
// (`x-forwarded-prefix`): the public URL a DPoP proof's `htu` names, which a real service is configured
// with (`WORKBENCH_PUBLIC_URL`).
//
//   PORT                       the origin the browser uses
//   HOST                       the interface both listen on (default the loopback: with sign-in off, nothing
//                              beyond this machine may reach the services through it)
//   VIEWER_API, SEARCH_API,    /api/viewer, /api/search, /api/annotator → each service's root
//   ANNOTATOR_API
//   OIDC_MOCK                  /oidc and /oidc-dex → the mock issuer in its two shapes (the Playwright suite's; unset,
//                              neither route)
//   WORKBENCH_APP_CONFIG_FILE  passed through to serve.ts (absent: /config.json 404s and the app refuses to run)
//   INNER_PORT                 where serve.ts listens behind this edge (default PORT + 1000, the local stack's; the
//                              Playwright suite names its own, inside its port window, `e2e/ports.ts`)

const PORT = Number(process.env.PORT);
const HOST = process.env.HOST ?? '127.0.0.1';
const INNER = process.env.INNER_PORT ? Number(process.env.INNER_PORT) : PORT + 1000;

const env = process.env;
// Each route strips its prefix: the upstream answers at its root.
const routes: { prefix: string; target: string | undefined }[] = [
	{ prefix: '/api/viewer', target: env.VIEWER_API },
	{ prefix: '/api/search', target: env.SEARCH_API },
	{ prefix: '/api/annotator', target: env.ANNOTATOR_API },
	{ prefix: '/oidc', target: env.OIDC_MOCK },
	{ prefix: '/oidc-dex', target: env.OIDC_MOCK },
];

const inner = Bun.spawn(['bun', 'serve.ts'], {
	cwd: new URL('.', import.meta.url).pathname,
	env: { ...process.env, PORT: String(INNER), HOST },
	stdout: 'inherit',
	stderr: 'inherit',
});
// The edge owns its serve.ts: stopping the edge stops it, or a stopped suite leaves the app
// listening on INNER, and the next run's edge fails to bind there.
process.on('exit', () => inner.kill());
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
	process.on(signal, () => {
		inner.kill();
		process.exit(0);
	});
}
for (let tries = 0; ; tries++) {
	const up = await fetch(`http://${HOST}:${INNER}/`).then(
		(r) => r.ok,
		() => false,
	);
	if (up) break;
	if (tries > 100) throw new Error('serve.ts did not start');
	await Bun.sleep(50);
}

/** Response headers that describe the hop itself. */
const DROPPED = ['content-length', 'transfer-encoding', 'connection'];

Bun.serve({
	hostname: HOST,
	port: PORT,
	// Bun closes a connection idle for 10 s by default, which cut a cold waveform of a five-hour film (built in 18 s,
	// measured 2026-11-29) as an empty response. Each service bounds its own reads (the waveform's 120 s deadline), so the
	// stand-in waits as long as they do, as the Gateway's routes name no timeout.
	idleTimeout: 0,
	async fetch(req) {
		const url = new URL(req.url);
		const match = routes.find(
			(r) => r.target && (url.pathname === r.prefix || url.pathname.startsWith(`${r.prefix}/`)),
		);
		const path = match ? url.pathname.slice(match.prefix.length) || '/' : url.pathname;
		const base = match ? match.target! : `http://${HOST}:${INNER}`;
		const headers = new Headers(req.headers);
		headers.set('x-forwarded-host', url.host);
		if (match) headers.set('x-forwarded-prefix', match.prefix);
		headers.delete('host');
		// What a service compresses reaches the browser so, as through the Gateway: `fetch` would ask for it by itself.
		if (!headers.has('accept-encoding')) headers.set('accept-encoding', 'identity');
		let upstream: Response;
		try {
			upstream = await fetch(`${base}${path}${url.search}`, {
				method: req.method,
				headers,
				body: req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer(),
				redirect: 'manual',
				decompress: false,
				// A browser that leaves a stream (the project's live changes) ends it upstream too.
				signal: req.signal,
			});
		} catch (err) {
			// The runtime's own words stay in this log: a browser is told which service, as a Gateway says it, in plain
			// words rather than the problem the services answer in (`#lib/api/client.ts` tells the two apart so), and
			// nothing about this machine.
			if (req.signal.aborted) return new Response(null, { status: 499 });
			console.error(`edge: ${match?.prefix ?? 'the app'} unreachable: ${String(err)}`);
			const service = match ? match.prefix.slice('/api/'.length) : 'app';
			return new Response(`Bad Gateway: the ${service} service could not be reached`, {
				status: 502,
				headers: { 'content-type': 'text/plain' },
			});
		}
		const out = new Headers(upstream.headers);
		for (const name of DROPPED) out.delete(name);
		return new Response(upstream.body, { status: upstream.status, headers: out });
	},
});

console.log(`edge on ${HOST}:${PORT} (app on ${HOST}:${INNER})`);
