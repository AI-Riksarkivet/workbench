/**
 * The keys of an item that has time (a recording, a video), with what each does there. One list for the handler that
 * acts on them, the help that names them and the tool rail, which leaves a letter to the time when both would claim it:
 * on such an item a key means one thing. The arrows, Space and + − 0 are the time's wherever the focus is on the item;
 * the picture of a video zooms and pans with its own buttons, the wheel and the Pan tool.
 */

/** A key of the time canvas and what it does on a recording and on a video, as the help lists it. */
export interface TimeKey {
	keys: string;
	/** What it does on a recording; on a video too, unless `onVideo` says otherwise. */
	does: string;
	/** What it does on a video, where that differs. */
	onVideo?: string;
	/** Only on a video. */
	video?: true;
}

export const TIME_KEYS: readonly TimeKey[] = [
	{ keys: 'Space · Shift+Space', does: 'Play or pause · play the selected region' },
	{
		keys: '← →',
		does: 'Move the playhead 100 ms back or on; Shift a second, Alt 10 ms',
		onVideo: 'Step a frame back or on; Shift a second, Alt 10 ms',
	},
	{
		keys: '[ · ]',
		does: 'Set the selected region’s start · end at the playhead (nothing selected: mark one)',
	},
	{
		keys: ', . · < >',
		does: 'Nudge the selected region’s start · end 10 ms (Alt: 100 ms)',
		onVideo: 'Nudge the selected region’s start · end a frame (Alt: 100 ms)',
	},
	{ keys: 'N · P', does: 'Next · previous region' },
	{ keys: 'L · S', does: 'Loop the selected region · snap edges to the playhead and each other' },
	{
		keys: 'T',
		does: 'Copy the selected track’s box to the next frame, as a keyframe',
		video: true,
	},
	{ keys: 'O', does: 'Mark the selected track outside the picture here, or back in', video: true },
	{ keys: '+ · − · 0', does: 'Zoom the time line in · out · to the whole recording' },
];

/** What a key does on an item of `kind`. */
export const timeKeyDoes = (key: TimeKey, kind: 'audio' | 'video'): string =>
	kind === 'video' ? (key.onVideo ?? key.does) : key.does;

/** The letters the time canvas takes, which no tool's key may also claim on an item with time. */
export const TIME_LETTERS: ReadonlySet<string> = new Set(['n', 'p', 'l', 's', 't', 'o']);
