/** Where a map's points come from. */
import type { ChunkRef } from '@workbench/arrow/chunks';
import type { AtlasAssembly, Points } from './points.ts';

/**
 * The points a map draws: held in memory, or read as the view needs them. `name` says which points they are, among all
 * the page reads: the chunks held are found by it, so two servers' points never share one. Another source of the same
 * name (the same points read again) keeps the camera, the selection, the filter and what is hidden; one of another name
 * starts afresh. A map loads each source object it is given, so make one and keep it.
 */
export type PointSource = { name: string } & (
	| { points: Points }
	| {
			/** The points' manifest, assembled as its chunks arrive; `signal` gives the read up, and `again` says the answer
			 *  had before is not to be used. */
			open: (signal: AbortSignal, again: boolean) => Promise<AtlasAssembly>;
			/** One chunk's bytes, an Arrow stream. An error whose `status` is 404 says the chunk is no longer listed: the
			 *  manifest is asked for again, once. */
			chunk: (ref: ChunkRef, signal: AbortSignal) => Promise<Uint8Array>;
	  }
);
