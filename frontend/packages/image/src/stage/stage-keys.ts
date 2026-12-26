/** The keys of the image stage, where its holder has it take keys (`keyboard`): the table its handler asks, for a list of
 *  shortcuts of the app's own. */
import type { Shortcut } from '@workbench/keys';

export const STAGE_KEYS = {
	pan: {
		press: ['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'],
		does: 'Move over a picture larger than its frame; Shift faster',
	},
	zoomIn: { press: ['+', '='], does: 'Zoom in' },
	zoomOut: { press: ['-', '_'], does: 'Zoom out' },
	fit: { press: ['0'], does: 'Fit the picture' },
	actual: { press: ['1'], does: 'Show it at its own size' },
} as const satisfies Record<string, Shortcut>;
