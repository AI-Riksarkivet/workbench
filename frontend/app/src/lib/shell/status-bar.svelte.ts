/**
 * What the open page says at the foot of the page, in the shell's status bar: where the page stands (a dataset's
 * description, its tables and their versions, a newer version; a project's state; whether live updates are
 * connected; where the canvas's work stands, and its last outcome). The shell draws the line and knows nothing of what is in it, so a shared
 * module stays free of either half of the product; the page hands over its segments as a snippet and the plain values
 * they are drawn from, as it hands the header its part (`header-part.svelte.ts`). A page that hands nothing over gets
 * no bar: the shell draws no empty strip.
 */
import { Shown } from './shown.svelte.ts';

/** The page's segments, and the values they are drawn from. */
export const statusBar = new Shown();
