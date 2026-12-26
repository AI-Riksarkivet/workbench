/**
 * What a task's canvas labels: a picture; the recording or video its unit is a part of, with what the dataset says of
 * that document's time (its parts and its speakers) and the task's own stretch of it; or a text, the item's row's own.
 */
import type { MediaLink } from '#lib/api/media-links.svelte.ts';
import type { DiarTurns } from '@workbench/explorer-api';

/** A part of a document: one of its segments (a speaker's turn, a shot), with what it says. */
export interface Part {
	start: number;
	end: number;
	text: string;
	speaker?: string;
	/** The task's own part, which the view opens on. */
	own: boolean;
}

export type CanvasMedia =
	| { kind: 'image'; url: string }
	/** `why`: why the item's text cannot be read, where its description names a column its tables do not hold. */
	| { kind: 'text'; text: string | null; why: string | null }
	| {
			kind: 'audio' | 'video';
			url: string;
			/** A fresh link to the same media, for when `url` stops serving (a link lives minutes, a labeling session
			 *  longer), or why none could be signed. */
			renew: () => Promise<MediaLink | null>;
			/** The link that serves now: the one held, or one signed anew shortly before it lapses, so a read after a long
			 *  pause is not refused. */
			current: () => Promise<MediaLink | null>;
			/** Seconds until the link `url` is due to be signed again, null when it holds (`MediaLinks.dueIn`). */
			dueIn: (url: string) => number | null;
			dataset: string;
			docId: string;
			parts: readonly Part[];
			turns: DiarTurns;
			focus: { start: number; end: number } | null;
	  };
