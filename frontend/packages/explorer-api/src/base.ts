/**
 * Where `/api/*` lives and how it is reached: the package's one transport seam.
 *
 * The browser-only app installs a TRANSPORT (`setTransport`): its own fetch, which signs every call
 * with the tab's DPoP key and times it out, and a URL map that puts each service's path on that
 * service's public base (the Gateway routes the base to the service). Nothing in this package holds a
 * token or knows a base.
 *
 * Framework-agnostic on purpose: this package never imports `$app/*`.
 */

/** The fetch this package calls through: the platform's, or the one a transport installs. */
export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** How the browser-only app reaches the services: its signed fetch, and where each path lives. */
export interface Transport {
	fetch: Fetcher;
	/** The URL of a service path (`/api/search?...`, `/api/documents?...`), on that service's base. */
	url: (path: string) => string;
}

let transport: Transport | null = null;

/** Install the app's transport, once per page life: a second, different one is refused, since every
 *  read already in flight was addressed through the first. */
export function setTransport(next: Transport): void {
	if (transport && transport !== next) {
		throw new Error('@workbench/explorer-api: a transport is already installed');
	}
	transport = next;
}

/** Test-only: drop the installed transport. Production code must never call this. */
export function resetTransport(): void {
	transport = null;
}

/** The fetch every call goes through: the installed transport's, else the platform's. A stable
 *  function, so a caller can tell the default apart from a fetcher a test injects. */
export const apiFetch: Fetcher = (input, init) => (transport?.fetch ?? fetch)(input, init);

/** {@link apiFetch}, each request ended once `signal` is aborted. */
export const endedBy =
	(signal: AbortSignal): Fetcher =>
	(input, init) =>
		apiFetch(input, { ...init, signal });

/** A service path's URL: on its service's base under a transport, else the path itself. */
export function apiUrl(path: string): string {
	return transport ? transport.url(path) : path;
}
