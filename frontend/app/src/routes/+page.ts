import { redirect } from '@sveltejs/kit';
import { landingOf } from '#lib/landing.ts';
import { projectOf } from '#lib/project.ts';
import type { PageLoad } from './$types';

// The root is where a person lands, after signing in too: their tasks when labeling is their only work, else the
// datasets, with the reader's project kept (`#lib/landing.ts`). A deep link names its page and never passes here.
export const load: PageLoad = async ({ parent, url }) => {
	const { me } = await parent();
	redirect(307, landingOf(me, projectOf(url)));
};
