/**
 * What the open page puts in the header beside its name in the path: a dataset's view picker. The shell draws it and
 * knows nothing of what it is, so a shared module stays free of either half of the product; the page that owns the
 * control hands over a snippet and the plain values it is drawn from while it is mounted (`shown.svelte.ts` says the
 * rule), as it names its crumbs (`crumb-names.svelte.ts`). A module and not a context because the header sits outside
 * the page, in the root layout's shell.
 */
import { Shown } from './shown.svelte.ts';

export const headerPart = new Shown();
