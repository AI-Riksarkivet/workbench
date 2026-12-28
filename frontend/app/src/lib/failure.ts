import { isHttpError } from '@sveltejs/kit';
import { ApiError, type RefusedFilter } from '@workbench/explorer-api';

/** The HTTP status a failed read was refused with, or null where no service answered it. */
export function statusOf(err: unknown): number | null {
	return isHttpError(err) || err instanceof ApiError ? err.status : null;
}

/** Whether a read was given up because its time had passed: the service was reached, and is slow. */
export const timedOut = (err: unknown): boolean =>
	err instanceof Error && err.name === 'TimeoutError';

/** What a failed read says, in the service's own words: a read through `reads.svelte.ts`
 *  (`orFail`) throws SvelteKit's HTTP error, a call through the explorer's client its `ApiError`. */
export function failureText(err: unknown): string {
	if (isHttpError(err)) return err.body.message;
	if (err instanceof ApiError) return err.detail;
	if (timedOut(err)) return 'No answer came in time.';
	return err instanceof Error ? err.message : String(err);
}

/** The filter a failed read was refused for, or null where it failed otherwise. */
export function refusedFilter(err: unknown): RefusedFilter | null {
	if (isHttpError(err)) return err.body.filter ?? null;
	return err instanceof ApiError ? (err.filter ?? null) : null;
}

/** Whether an answer of `status` says nothing of what was asked, so asking again may answer it: none came (0), or the
 *  service failed or was busy. Any other refusal is an answer. */
export const mayPass = (status: number): boolean => status === 0 || status === 429 || status >= 500;

/** Whether an answer of `status` refuses the request itself, so the same request is refused however often it is made.
 *  Other refusals may be lifted: a right given, a file put back. */
export const refusesRequest = (status: number): boolean => [400, 413, 422].includes(status);

/** Whether asking a failed read again may answer it (`mayPass`). */
export const isPassing = (err: unknown): boolean => mayPass(statusOf(err) ?? 0);
