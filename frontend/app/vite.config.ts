import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { readFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { uiKit } from '@ui-kit/core/vite';
import { build, defineConfig, type Connect, type Plugin, type ProxyOptions } from 'vite';
import { APPEARANCE } from './src/lib/appearance-options.ts';

// The dev server's runtime config: `WORKBENCH_APP_CONFIG_FILE` when set, else the committed
// `dev/config.json`, which turns sign-in off (`{"signIn": false}`) and names each service's public base,
// as the local stack runs them (`scripts/local-stack.sh`). A config with sign-in names an issuer and the
// workbench's own public client instead. The preview server serves the built app as the image does, so
// it reads `WORKBENCH_APP_CONFIG_FILE` alone. Either way a config the app cannot use fails closed.
const DEV_CONFIG = fileURLToPath(new URL('./dev/config.json', import.meta.url));

/** The issuer's origin, when the config names an absolute issuer. */
function issuerOrigin(file: string): string | null {
	try {
		const issuer: unknown = (JSON.parse(readFileSync(file, 'utf8')) as { issuer?: unknown }).issuer;
		return typeof issuer === 'string' && URL.canParse(issuer) ? new URL(issuer).origin : null;
	} catch {
		return null;
	}
}

/** `connect-src` widened by exactly one origin, every other directive as SvelteKit wrote it. */
function allowConnect(policy: string, origin: string): string {
	return policy
		.split(';')
		.map((d) => d.trim())
		.filter(Boolean)
		.map((d) => (d.startsWith('connect-src ') ? `${d} ${origin}` : d))
		.join('; ');
}

function appConfig(): Plugin {
	const serveFrom =
		(file: string | undefined): Connect.NextHandleFunction =>
		(req, res, next) => {
			if (req.url !== '/config.json' || !file) return next();
			res.setHeader('content-type', 'application/json');
			res.setHeader('cache-control', 'no-store');
			res.end(readFileSync(file));
		};
	// Under `vite dev` SvelteKit sends the plugin's `csp` as a response HEADER, which would block the
	// browser's discovery and token requests to a cross-origin issuer. The page's policy gains that
	// issuer's origin in `connect-src`, as `serve.ts` does for the image; the built app's own policy is
	// untouched.
	const allowIssuer =
		(file: string): Connect.NextHandleFunction =>
		(_req, res, next) => {
			const origin = issuerOrigin(file);
			if (!origin) return next();
			const setHeader = res.setHeader.bind(res);
			res.setHeader = (name: string, value: number | string | readonly string[]): ServerResponse =>
				setHeader(
					name,
					name.toLowerCase() === 'content-security-policy' && typeof value === 'string'
						? allowConnect(value, origin)
						: value,
				);
			next();
		};
	return {
		name: 'app-config',
		configureServer: (server) => {
			const file = process.env.WORKBENCH_APP_CONFIG_FILE || DEV_CONFIG;
			server.middlewares.use(serveFrom(file));
			server.middlewares.use(allowIssuer(file));
		},
		configurePreviewServer: (server) =>
			void server.middlewares.use(serveFrom(process.env.WORKBENCH_APP_CONFIG_FILE)),
	};
}

/**
 * `/browser-check.js`: the check that a browser can run the app at all, with the page that says why it cannot
 * (`src/lib/browser-check.ts`, ADR 0018), built into one classic script that `app.html` runs in <head> before the app's
 * stylesheets and modules (a module would run after them). Same-origin, so the strict CSP admits it with no hash. Built
 * for old syntax, since its readers include browsers too old for the app. Emitted into the client build, and served by
 * the dev server, as the design system's appearance boot script is.
 */
function browserCheck(): Plugin {
	const entry = fileURLToPath(new URL('./src/lib/browser-check.ts', import.meta.url));
	const fileName = 'browser-check.js';
	const bundle = async (): Promise<string> => {
		const result = await build({
			configFile: false,
			logLevel: 'silent',
			build: {
				write: false,
				minify: true,
				target: 'es2015',
				rollupOptions: { input: entry, output: { format: 'iife', entryFileNames: fileName } },
			},
		});
		for (const output of Array.isArray(result) ? result : [result]) {
			if (!('output' in output)) continue;
			const chunk = output.output.find((item) => item.type === 'chunk');
			if (chunk?.type === 'chunk') return chunk.code;
		}
		throw new Error('the browser check built to nothing');
	};
	let ssr = false;
	return {
		name: 'browser-check',
		configResolved: (config) => void (ssr = Boolean(config.build.ssr)),
		async generateBundle() {
			if (!ssr) this.emitFile({ type: 'asset', fileName, source: await bundle() });
		},
		configureServer: (server) =>
			void server.middlewares.use((req, res, next) => {
				if (req.url !== `/${fileName}`) return next();
				bundle().then((code) => {
					res.setHeader('content-type', 'text/javascript');
					res.setHeader('cache-control', 'no-store');
					res.end(code);
				}, next);
			}),
	};
}

/**
 * Every `import()` of the built app asks for its files again when they do not come (`src/lib/again.ts`). Vite calls one
 * helper for each, SvelteKit's for a page's code included, and offers no way to ask again: its `vite:preloadError` only
 * tells of a failure. So the helper it exports is wrapped, and a Vite whose helper reads otherwise fails the build here.
 */
function importsAgain(): Plugin {
	const again = fileURLToPath(new URL('./src/lib/again.ts', import.meta.url));
	const exported = 'export const __vitePreload =';
	return {
		name: 'imports-again',
		apply: 'build',
		transform: {
			filter: { id: /^\0vite\/preload-helper\.js$/ },
			handler(code) {
				if (!code.includes(exported)) this.error('Vite’s preload helper is not exported as it was');
				return {
					code:
						`import { again } from ${JSON.stringify(again)};\n` +
						`${code.replace(exported, 'const once =')};\n` +
						`${exported} (...asked) => again(() => once(...asked));`,
					map: null,
				};
			},
		},
	};
}

// Every `/api/*` call is same-origin. The dev server forwards them to the Gateway at
// `WORKBENCH_EDGE_URL`, the same routes a deployed app takes: the local stack's `edge.ts` serves them.
// (The Playwright suite runs the built app behind `edge.ts` with its mocks instead.)
const EDGE = process.env.WORKBENCH_EDGE_URL ?? 'http://127.0.0.1:8700';
const proxy: Record<string, ProxyOptions> = { '/api': { target: EDGE, changeOrigin: true } };

export default defineConfig({
	plugins: [
		appConfig(),
		// The design system: its sources compiled by this build (left out of pre-bundling), and the appearance boot
		// script `/appearance-boot.js`, which `app.html` loads before the first paint (same-origin, so the strict CSP
		// admits it with no hash), with the options the root layout starts the store with.
		uiKit(APPEARANCE),
		browserCheck(),
		importsAgain(),
		tailwindcss(),
		sveltekit({
			preprocess: vitePreprocess(),
			compilerOptions: { experimental: { async: true } },
			// A single-page app with no backend of its own: every route renders in the browser from
			// `index.html`, which `serve.ts` (and any static server) answers for an unknown path.
			adapter: adapter({ fallback: 'index.html' }),
			// The content security policy travels with the app. `hash` puts the SHA-256 of SvelteKit's
			// inline bootstrap script into the page's own CSP meta tag; `serve.ts` sends the same policy as
			// a header, adding the issuer's origin to `connect-src` when the issuer is another origin.
			csp: {
				mode: 'hash',
				directives: {
					'default-src': ['self'],
					'script-src': ['self'],
					// Svelte and Bits UI set inline `style` attributes (positioning, transitions).
					'style-src': ['self', 'unsafe-inline'],
					// Signed media is same-origin: the viewer's links are paths on this origin.
					'img-src': ['self', 'data:', 'blob:'],
					'media-src': ['self'],
					'font-src': ['self', 'data:'],
					'connect-src': ['self'],
					'worker-src': ['self', 'blob:'],
					'object-src': ['none'],
					'base-uri': ['self'],
					'form-action': ['self'],
				},
			},
		}),
	],
	// A library's licence and copyright header (`/*!`, `@license`) stays in the chunk that carries its code: mediabunny's
	// MPL-2.0 asks that its headers are kept (`NOTICE`).
	build: { rolldownOptions: { output: { comments: { legal: true } } } },
	server: { port: 5173, strictPort: true, proxy },
	preview: { port: 4173, strictPort: true, proxy },
});
