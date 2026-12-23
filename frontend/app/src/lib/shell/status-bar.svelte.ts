/**
 * What the open page says at the foot of the page, in the shell's status bar: where the page stands. A dataset's says
 * its tables, when they were last written and that a newer version exists, and that nothing describes it where nothing
 * does; a project's whether live updates are connected; an item's canvas, besides, its project's state, where the work
 * stands and its last outcome. The shell draws the line and knows nothing of what is in it, so a shared module stays
 * free of either half of the product; the page hands over its segments as a snippet and the plain values they are drawn
 * from, as it hands the header its part (`header-part.svelte.ts`). A page that hands nothing over gets no bar: the
 * shell draws no empty strip.
 */
import { Shown } from './shown.svelte.ts';

/** The page's segments, and the values they are drawn from. */
export const statusBar = new Shown();
