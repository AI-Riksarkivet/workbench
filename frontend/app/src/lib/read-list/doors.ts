/**
 * The doors of the viewer and search in words, as the Load times panel and the status bar name a read: what was asked
 * for, on which table where the path names one, and the panel that shows it. Read off the path the page sent, so a read
 * is named from the moment it is sent. A door this list does not know is named by its path.
 */

/** Where in the app a read's answer is shown: what the Load times panel narrows by. */
export const SHOWN_IN = [
	'Results',
	'Rows',
	'Atlas',
	'Graph',
	'Tree',
	'Player',
	'Row',
	'Similar',
	'Query',
	'Schema',
	'Page',
] as const;
export type ShownIn = (typeof SHOWN_IN)[number];

export interface Door {
	name: string;
	shownIn: ShownIn;
	/** Reads one gesture makes several of (a map's chunks): those of one family sent together are listed as one. */
	family?: string;
	/** In a family, what one such read is (`chunk`), for the count; none for the read that finds the others. */
	each?: string;
	/** What it answers, where the answer is made of no table's rows and so says nothing of itself. */
	about?: string;
	/** The page asks it on its own (a check for newer versions, links for pictures): never the status bar's last read. */
	quiet?: true;
}

type Named = Omit<Door, 'name'> & { name: string | ((at: RegExpExecArray) => string) };

const table = (at: RegExpExecArray): string => decodeURIComponent(at[1] ?? '');

const METADATA = 'From the tables’ metadata, no row read';

/** Each door's path, below its service's base, and what it is called; the first that matches names the read. */
const DOORS: readonly (readonly [RegExp, Named])[] = [
	[/^\/api\/search$/, { name: 'Search', shownIn: 'Results' }],
	[/^\/api\/search\/similar$/, { name: 'More like this', shownIn: 'Results' }],
	[/^\/api\/rows$/, { name: 'Items', shownIn: 'Results' }],
	[/^\/api\/documents$/, { name: 'Documents', shownIn: 'Results' }],
	[/^\/api\/documents\/[^/]+$/, { name: 'Document', shownIn: 'Player' }],
	[
		/^\/api\/columns$/,
		{ name: 'Columns to filter by', shownIn: 'Results', about: METADATA, quiet: true },
	],
	[/^\/api\/row$/, { name: 'Row', shownIn: 'Row' }],
	[/^\/api\/neighbours$/, { name: 'Similar items', shownIn: 'Similar' }],
	[/^\/api\/atlas\/status$/, { name: 'Atlas status', shownIn: 'Atlas' }],
	[/^\/api\/atlas\/points$/, { name: 'Atlas points', shownIn: 'Atlas', family: 'atlas points' }],
	[
		/^\/api\/atlas\/sample$/,
		{ name: 'Atlas points', shownIn: 'Atlas', family: 'atlas points', each: 'sample' },
	],
	[
		/^\/api\/atlas\/points\/[^/]+$/,
		{ name: 'Atlas points', shownIn: 'Atlas', family: 'atlas points', each: 'chunk' },
	],
	[/^\/api\/atlas\/chunks/, { name: 'Rows of a selection', shownIn: 'Results' }],
	[/^\/api\/atlas\/chunk\//, { name: 'Item', shownIn: 'Player' }],
	[/^\/api\/doc-chunks\/[^/]+$/, { name: 'Transcript', shownIn: 'Player', family: 'transcript' }],
	[
		/^\/api\/doc-chunks\/[^/]+\/[^/]+$/,
		{ name: 'Transcript', shownIn: 'Player', family: 'transcript', each: 'chunk' },
	],
	[/^\/api\/chunk-alignments\//, { name: 'Word timings', shownIn: 'Player' }],
	[/^\/api\/diarization\//, { name: 'Speakers', shownIn: 'Player' }],
	[/\/documents\/[^/]+\/peaks$/, { name: 'Waveform', shownIn: 'Player' }],
	[
		/\/documents\/[^/]+\/spectrogram$/,
		{ name: 'Spectrogram', shownIn: 'Player', family: 'spectrogram' },
	],
	[
		/\/documents\/[^/]+\/spectrogram\/\d+\/\d+$/,
		{ name: 'Spectrogram', shownIn: 'Player', family: 'spectrogram', each: 'tile' },
	],
	[/^\/api\/topics$/, { name: 'Topic tree', shownIn: 'Tree' }],
	[/^\/api\/graph\/status$/, { name: 'Graph status', shownIn: 'Graph' }],
	[/^\/api\/graph\/subgraph$/, { name: 'Graph', shownIn: 'Graph' }],
	[/^\/api\/graph\/search$/, { name: 'Entities by name', shownIn: 'Graph' }],
	[/^\/api\/graph\/entity$/, { name: 'Entity', shownIn: 'Graph' }],
	[/^\/api\/graph\/neighbours$/, { name: 'An entity’s neighbours', shownIn: 'Graph' }],
	[/^\/api\/graph\/paths$/, { name: 'Paths between entities', shownIn: 'Graph' }],
	[/^\/api\/graph\/rows$/, { name: 'Rows mentioning entities', shownIn: 'Results' }],
	[/\/tables\/([^/]+)\/rows$/, { name: (at) => `Rows of ${table(at)}`, shownIn: 'Rows' }],
	[/\/tables\/([^/]+)\/rows\/\d+$/, { name: (at) => `Row of ${table(at)}`, shownIn: 'Row' }],
	[/\/tables\/([^/]+)\/profile$/, { name: (at) => `Profile of ${table(at)}`, shownIn: 'Page' }],
	[/\/tables\/([^/]+)\/atlas$/, { name: (at) => `Atlas of ${table(at)}`, shownIn: 'Atlas' }],
	[/\/tables\/([^/]+)\/graph$/, { name: (at) => `Graph of ${table(at)}`, shownIn: 'Graph' }],
	[
		/\/tables\/([^/]+)\/graph\/check$/,
		{ name: (at) => `Graph of ${table(at)}, tried`, shownIn: 'Graph' },
	],
	[
		/\/tables\/([^/]+)\/graph\/neighbours$/,
		{ name: (at) => `A node’s neighbours in ${table(at)}`, shownIn: 'Graph' },
	],
	[
		/\/tables\/([^/]+)\/graph\/paths$/,
		{ name: (at) => `Paths between nodes of ${table(at)}`, shownIn: 'Graph' },
	],
	[/\/tables\/([^/]+)\/tree$/, { name: (at) => `Tree of ${table(at)}`, shownIn: 'Tree' }],
	[
		/\/tables\/([^/]+)\/tree\/check$/,
		{ name: (at) => `Tree of ${table(at)}, tried`, shownIn: 'Tree' },
	],
	[
		/\/tables\/([^/]+)\/(?:graph|tree)\/rows$/,
		{ name: (at) => `A node’s rows of ${table(at)}`, shownIn: 'Rows' },
	],
	[/^\/api\/datasets\/[^/]+\/query$/, { name: 'Query', shownIn: 'Query' }],
	[/^\/api\/datasets\/[^/]+\/query\/graph$/, { name: 'Answer drawn', shownIn: 'Query' }],
	[/^\/api\/datasets\/[^/]+\/schema$/, { name: 'Schema', shownIn: 'Schema', about: METADATA }],
	[/^\/api\/datasets\/[^/]+\/check$/, { name: 'Check of keys and references', shownIn: 'Schema' }],
	[
		/^\/api\/datasets\/[^/]+\/descriptor$/,
		{
			name: 'Description',
			shownIn: 'Page',
			about: 'What each table and column is for',
			quiet: true,
		},
	],
	[
		/^\/api\/datasets\/[^/]+\/descriptor\/suggestion$/,
		{ name: 'Suggested description', shownIn: 'Page', about: 'What the tables’ columns suggest' },
	],
	[/^\/api\/datasets\/[^/]+\/history$/, { name: 'Versions of a table', shownIn: 'Page' }],
	[
		/^\/api\/datasets\/[^/]+\/versions$/,
		{
			name: 'Check for newer versions',
			shownIn: 'Page',
			about: 'The latest version of each table',
			quiet: true,
		},
	],
	[
		/^\/api\/datasets$/,
		{ name: 'Datasets', shownIn: 'Page', about: 'What each source holds', quiet: true },
	],
	[/^\/api\/datasets\/[^/]+$/, { name: 'Tables and versions', shownIn: 'Page', about: METADATA }],
	[
		/^\/api\/datasets\/[^/]+\/summary$/,
		{ name: 'Summary for its card', shownIn: 'Page', about: METADATA, quiet: true },
	],
	[
		/^\/api\/signed-media$/,
		{
			name: 'Media links',
			shownIn: 'Page',
			family: 'media links',
			each: 'request',
			about: 'Short links the browser fetches pictures and sound by',
			quiet: true,
		},
	],
	[
		/^\/api\/health$/,
		{ name: 'Service status', shownIn: 'Page', about: 'Whether the services answer', quiet: true },
	],
];

/** The door `path` (a service's own) asks. */
export function doorOf(path: string): Door {
	for (const [pattern, { name, ...door }] of DOORS) {
		const at = pattern.exec(path);
		if (at) return { ...door, name: typeof name === 'string' ? name : name(at) };
	}
	return { name: path.replace(/^\/api\//, ''), shownIn: 'Page' };
}
