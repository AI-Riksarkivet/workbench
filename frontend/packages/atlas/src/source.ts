/** Where a map's points come from. */
import type { ChunkRef } from '@workbench/arrow/chunks';
import type { AtlasAssembly, Points } from './points.ts';

/**
 * The points a map draws: held in memory, or read as the view needs them. `name` says which points they are: another
 * source of the same name (the same points read again) keeps the camera, the selection, the filter and what is hidden;
 * one of another name starts afresh.
 */
export type PointSource = { name: string } & (
	| { points: Points }
	| {
			/** The points' manifest, assembled as its chunks arrive; `again` where the answer had before is not to be used. */
			open: (again: boolean) => Promise<AtlasAssembly>;
			/** One chunk's bytes, an Arrow stream. An error whose `status` is 404 says the chunk is no longer listed: the
			 *  manifest is asked for again, once. */
			chunk: (ref: ChunkRef, signal: AbortSignal) => Promise<Uint8Array>;
	  }
);
