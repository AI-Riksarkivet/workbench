import { redirect } from '@sveltejs/kit';
import type { LayoutLoad } from './$types';

// A page of a project names it in its path alone. A link kept from before may name it a second time, or another one,
// as the reader's project (`?project=`): it opens at the one address.
export const load: LayoutLoad = ({ url }) => {
	if (!url.searchParams.has('project')) return;
	const search = new URLSearchParams(url.searchParams);
	search.delete('project');
	redirect(307, `${url.pathname}${search.size > 0 ? `?${search}` : ''}${url.hash}`);
};
