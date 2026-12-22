import { isHttpError } from '@sveltejs/kit';
import { ApiError } from '@workbench/explorer-api';

/** The HTTP status a failed read was refused with, or null where no service answered it. */
export function statusOf(err: unknown): number | null {
	return isHttpError(err) || err instanceof ApiError ? err.status : null;
}

/** What a failed read says, in the service's own words: a read through `reads.svelte.ts`
 *  (`orFail`) throws SvelteKit's HTTP error, a call through the explorer's client its `ApiError`. */
export function failureText(err: unknown): string {
	if (isHttpError(err)) return err.body.message;
	if (err instanceof ApiError) return err.detail;
	return err instanceof Error ? err.message : String(err);
}

/** Whether a failed read says nothing of what was asked, so asking again may answer it: no answer came, the service
 *  failed or was busy. A refusal (any other 4xx) is an answer. */
export function isPassing(err: unknown): boolean {
	const status = isHttpError(err) || err instanceof ApiError ? err.status : 0;
	return status === 0 || status === 429 || status >= 500;
}
