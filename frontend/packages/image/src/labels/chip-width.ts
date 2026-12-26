import { CHIP_PADDING_X } from '@ui-kit/core/chip';
import { textWidth } from '@workbench/gpu/text-width';

/** The most a name chip is wide, in CSS pixels (`NameChips.svelte`: `max-w-40`), and its text's size. */
const CHIP_MAX_PX = 160;
export const CHIP_FONT_PX = 11;

/** A name chip's width on screen for `text`, in CSS pixels: its text at the chip's size, as the chip (`@ui-kit/core`'s
 *  `ChipButton`, which has no border) draws it, with its padding each side. */
export const chipWidth = (text: string): number =>
	Math.min(CHIP_MAX_PX, Math.ceil(textWidth(text, CHIP_FONT_PX)) + 2 * CHIP_PADDING_X);
