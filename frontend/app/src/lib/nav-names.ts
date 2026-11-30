/**
 * The words the sidebar's two top-level rows say: what the reader does there, not what the page lists. The pages keep
 * the names of the things they list ("Datasets", "Projects": their heading, breadcrumb and `<title>`, `PAGE_NAMES` in
 * `./nav.ts`), so a row reads as the act and the page it opens as the place.
 *
 * Kept here and nowhere else, with no imports, so the browser suite reads the same words (`e2e/rail.ts`) and renaming
 * a row is one line.
 */

/** The row that opens the datasets: looking at them, never changing them. */
export const EXPLORE = 'Explore';

/** The row that opens the projects: annotating a dataset's items with people and models. It also heads a dataset's
 *  "Send to a project", the way from that dataset into it. */
export const ANNOTATE = 'Annotate';
