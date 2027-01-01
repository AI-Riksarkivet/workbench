/**
 * The words of the menu's three places. The pages keep the names of the things they list ("Datasets", "Projects": their
 * heading, breadcrumb and `<title>`, `PAGE_NAMES` in `./nav.ts`).
 *
 * Kept here and nowhere else, with no imports, so the browser suite reads the same words (`e2e/rail.ts`) and renaming
 * a row is one line.
 */

/** What waits for the reader, and where they were last. */
export const HOME = 'Home';

/** The datasets: looking at them and searching them, never changing them. */
export const DATA = 'Data';

/** The projects, where items are labeled and reviewed. */
export const WORK = 'Work';

/** What each is for, said where it is offered. */
export const HOME_ABOUT = 'What waits for you, and where you were last';
export const DATA_ABOUT = 'Look at datasets and search them';
export const WORK_ABOUT = 'Label and review items in projects';
