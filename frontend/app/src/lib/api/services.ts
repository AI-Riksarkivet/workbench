/**
 * Where each service is, as `/config.json` named it: its public base on this origin. A service answers
 * its own paths below that base (the Gateway rewrites the base to the service's root), so a path a
 * service hands back (a signed media link, `/api/signed-media/<token>`) is joined to the same base.
 */
import type { ServiceName, Services } from '../config.ts';
import { reading } from './reading.ts';

let services: Services | null = null;

/** Set once, from `/config.json`, before any read runs. */
export function setServices(next: Services): void {
	services = next;
}

/** The service whose public base `url` (absolute, on this origin) is under, or null. */
export function serviceOf(url: string): ServiceName | null {
	if (services === null) return null;
	const path = new URL(url, 'http://local').pathname;
	const named = Object.entries(services) as [ServiceName, string][];
	return named.find(([, base]) => path === base || path.startsWith(`${base}/`))?.[0] ?? null;
}

/** `path` (the service's own, with a leading slash) on `name`'s public base. A read of the viewer or search of the
 *  dataset whose page is shown names the versions that page reads at (`./reading.ts`), whoever builds the path. */
export function serviceUrl(name: ServiceName, path: string): string {
	if (services === null) throw new Error('the services are read from /config.json before any call');
	return `${services[name]}${name === 'viewer' || name === 'search' ? reading.named(path) : path}`;
}
