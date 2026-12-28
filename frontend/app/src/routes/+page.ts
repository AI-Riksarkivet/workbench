import { redirect } from '@sveltejs/kit';
import { landingOf } from '#lib/landing.ts';
import { projectOf } from '#lib/project.ts';
import { who } from '#lib/shell/who.svelte.ts';
import type { PageLoad } from './$types';

// The root is where a person lands, after signing in too: their tasks when labeling is their only work, else the
// datasets, with the reader's project kept (`#lib/landing.ts`). A deep link names its page and never passes here.
export const load: PageLoad = async ({ parent, url }) => {
	// The layout's load asks who the reader is, and waits a moment for the answer.
	await parent();
	redirect(307, landingOf(who.me, projectOf(url)));
};
