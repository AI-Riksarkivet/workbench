/**
 * The shell's breadcrumb: every path segment of the route is a crumb, the first one the area
 * (`catalog`, `projects`, …), each linking back up its own path.
 */

export type Crumb = {
	id: string;
	label: string;
	/** The absolute, domain-relative path this crumb points at (`/data/tables`). */
	href: string;
};

/** Route words that are INITIALISMS, so sentence-casing does not turn them into words.
 *
 *  `/admin/dlq` sentence-cased to "Dlq", which reads as a misspelling rather than a name — the nav
 *  calls that page DLQ, and a crumb that renames the thing it points at is worse than an ugly one.
 *
 *  Deliberately a CLOSED list of the app's own route words, not a heuristic (a "≤4 letters ⇒
 *  acronym" rule would shout at `events`, `audit`); adding one is a decision, which is the point. */
const INITIALISMS = new Set(['dlq']);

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

/** A route word for display: dashes to spaces, sentence case, initialisms uppercased. */
function humanise(seg: string): string {
	const decoded = decode(seg);
	// A segment that is not plain lowercase words is an IDENTIFIER — `acme$features`, `A0060198`, a
	// uuid, a table name — and is left EXACTLY as it is, for a pathname whose route is unknown (a
	// 404). Capitalising a dataset id would misreport the data the page is about, which is a worse
	// failure than an ugly crumb. The guard tests the WHOLE label, not just its first character:
	// `media$catalog` starts with a lowercase letter but is an identifier.
	if (!/^[a-z][a-z-]*$/.test(decoded)) return decoded;
	const spaced = decoded.replace(/-/g, ' ');

	// Uppercase the initialisms, then sentence-case the rest. Per-word TITLE case is still refused —
	// it would render "api docs" as "Api Docs" — so only the first word is capitalised, and only when
	// it is not already an initialism carrying its own casing.
	const words = spaced.split(' ').map((w) => (INITIALISMS.has(w) ? w.toUpperCase() : w));
	const first = words[0]!;
	if (!INITIALISMS.has(first)) words[0] = first[0]!.toUpperCase() + first.slice(1);
	return words.join(' ');
}

/**
 * Crumbs for a domain-relative pathname, in order. Each segment becomes one crumb
 * keyed by its accumulated path prefix (so repeated segments like `/catalog/catalog`
 * stay unique) and carrying the `href` of that prefix, so the trail is navigable —
 * every crumb but the last links back up its own path.
 *
 * `routeId` is the route the pathname matched (`/catalog/tables/[table]`). A segment its route
 * declares as a parameter is a NAME the catalog owns (a project, warehouse, namespace or table id),
 * and its label is the percent-decoded segment, exactly as written: a URL segment alone cannot tell
 * the id `acme-wh` from a route word, and un-dashing or capitalising an id misreports the data the
 * page is about. Every other segment is a route word and is humanised.
 *
 * Route ids pair with the pathname one segment each, after dropping route groups (`(name)`), which
 * name no path segment. Static words and single required parameters (`[id]`) are handled; rest
 * (`[...rest]`) and optional (`[[lang]]`) parameters are not, because they match zero or several
 * segments and the app declares neither.
 */
export function pathCrumbs(pathname: string, routeId: string | null = null): Crumb[] {
	const segs = pathname.split('/').filter(Boolean);
	const routeSegs = routeId?.split('/').filter((seg) => seg && !/^\(.*\)$/.test(seg)) ?? [];
	return segs.map((seg, i) => {
		const id = segs.slice(0, i + 1).join('/');
		const label = routeSegs[i]?.startsWith('[') ? decode(seg) : humanise(seg);
		return { id, label, href: `/${id}` };
	});
}
