/**
 * Saved views shared by their link (ADR 0022): the annotator's `/views` doors, same-origin on the DPoP seam
 * (`client.ts`). Sharing sends a view's name and snapshot and answers its id, which the app makes a link of; opening the
 * link is a read of the view's dataset under the reader's own rights, refused (403 or 404, with the door's `detail`)
 * exactly as any read of that dataset is, and a 404 once its owner stopped sharing it. The listing answers only the
 * caller's own shared views of one dataset.
 *
 * A snapshot is answered as the app sent it and is never trusted for it: it is checked as a view read from this
 * browser's storage is, part by part, when it is applied (`#lib/dock/views.svelte.ts`).
 */
import * as v from 'valibot';
import { readJSON, writeJSON, writeNoContent, type ApiResult } from './client.ts';
import { serviceUrl } from './services.ts';

const UPSTREAM = 'the annotator';

const SharedViewSchema = v.object({
	view_id: v.string(),
	owner: v.string(),
	dataset: v.string(),
	name: v.string(),
	snapshot: v.record(v.string(), v.unknown()),
	shared_at: v.nullable(v.string()),
});
export type SharedView = v.InferOutput<typeof SharedViewSchema>;

const SharedViewsSchema = v.object({
	views: v.array(SharedViewSchema),
	/** Whether the caller shares more views of the dataset than the listing answers. */
	more: v.boolean(),
});
export type SharedViewsListing = v.InferOutput<typeof SharedViewsSchema>;

const enc = encodeURIComponent;

/** The shared view `viewId`, or the door's refusal. */
export function openSharedView(viewId: string): Promise<ApiResult<SharedView>> {
	return readJSON(serviceUrl('annotator', `/views/${enc(viewId)}`), SharedViewSchema, UPSTREAM);
}

/** The views the caller shares of `dataset`, newest first, and whether there are more than it answers. */
export function listSharedViews(dataset: string): Promise<ApiResult<SharedViewsListing>> {
	return readJSON(
		serviceUrl('annotator', `/views?${new URLSearchParams({ dataset })}`),
		SharedViewsSchema,
		UPSTREAM,
	);
}

/** Share a saved view of `dataset`: its name and what it holds. */
export function shareView({
	dataset,
	name,
	snapshot,
}: {
	dataset: string;
	name: string;
	snapshot: Record<string, unknown>;
}): Promise<ApiResult<SharedView>> {
	return writeJSON(
		serviceUrl('annotator', '/views'),
		{ dataset, name, snapshot },
		SharedViewSchema,
		UPSTREAM,
	);
}

/** Stop sharing a view the caller shares: its link opens nothing after. */
export function stopSharingView(viewId: string): Promise<ApiResult<null>> {
	return writeNoContent(serviceUrl('annotator', `/views/${enc(viewId)}`), UPSTREAM);
}
