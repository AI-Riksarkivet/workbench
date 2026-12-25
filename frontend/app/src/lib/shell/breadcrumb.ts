/**
 * The shell's breadcrumb, from the path: the area first (`datasets`, `projects`), then what is open in it, each linking
 * back up its own path.
 */

export type Crumb = {
	id: string;
	label: string;
	/** The absolute, domain-relative path this crumb points at (`/projects/vasa`). */
	href: string;
	/** Whether the segment is the name of a thing (a dataset, a project, an item) rather than a word of the route. */
	name: boolean;
};

/** Percent-decode a path segment for display, falling back to the raw text on a malformed
 *  escape (`decodeURIComponent` throws on a lone `%`). Ids like `acme$features` reach the
 *  URL encoded (`acme%24features`), and the raw form is unreadable in a breadcrumb. */
function decode(seg: string): string {
	try {
		return decodeURIComponent(seg);
	} catch {
		return seg;
	}
}

/** A route word for display: dashes to spaces, sentence case. */
function humanise(seg: string): string {
	const decoded = decode(seg);
	// A segment that is not plain lowercase words is an IDENTIFIER — `acme$features`, `A0060198`, a
	// uuid, a table name — and is left EXACTLY as it is, for a pathname whose route is unknown (a
	// 404). Capitalising a dataset id would misreport the data the page is about, which is a worse
	// failure than an ugly crumb. The guard tests the WHOLE label, not just its first character:
	// `media$catalog` starts with a lowercase letter but is an identifier.
	if (!/^[a-z][a-z-]*$/.test(decoded)) return decoded;
	const spaced = decoded.replace(/-/g, ' ');
	return spaced[0]!.toUpperCase() + spaced.slice(1);
}

/**
 * Crumbs for a domain-relative pathname, in order. Each segment becomes one crumb
 * keyed by its accumulated path prefix (so repeated segments stay unique) and carrying
 * the `href` of that prefix, so the trail is navigable —
 * every crumb but the last links back up its own path.
 *
 * `routeId` is the route the pathname matched (`/projects/[project]/tasks/[task]`). A segment its route
 * declares as a parameter is a NAME (a dataset's, a project's or an item's id),
 * and its label is the percent-decoded segment, exactly as written: a URL segment alone cannot tell
 * the id `acme-wh` from a route word, and un-dashing or capitalising an id misreports the data the
 * page is about. Every other segment is a route word and is humanised.
 *
 * `pages`, where given, holds the paths a route word is a page by, with the page's name. A word on the
 * way to something that is no page of its own (the `tasks` between a project and its item) is left out:
 * it says nothing the names beside it do not.
 *
 * Route ids pair with the pathname one segment each, after dropping route groups (`(name)`), which
 * name no path segment. Static words and single required parameters (`[id]`) are handled; rest
 * (`[...rest]`) and optional (`[[lang]]`) parameters are not, because they match zero or several
 * segments and the app declares neither.
 */
export function pathCrumbs(
	pathname: string,
	routeId: string | null = null,
	pages: ReadonlyMap<string, string> | null = null,
): Crumb[] {
	const segs = pathname.split('/').filter(Boolean);
	const routeSegs = routeId?.split('/').filter((seg) => seg && !/^\(.*\)$/.test(seg)) ?? [];
	return segs
		.map((seg, i) => {
			const id = segs.slice(0, i + 1).join('/');
			const href = `/${id}`;
			const name = routeSegs[i]?.startsWith('[') ?? false;
			return { id, label: name ? decode(seg) : (pages?.get(href) ?? humanise(seg)), href, name };
		})
		.filter((crumb, i) => crumb.name || i === segs.length - 1 || (pages?.has(crumb.href) ?? true));
}
