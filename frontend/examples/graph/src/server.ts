/** What `app.py` answers, as `@workbench/graph` asks for it: its columns are the package's own. */
import type { FoundPaths, GraphPart, GraphSource, Grown } from '@workbench/graph';

/** The graph the page opens on. */
export interface Opened {
	name: string;
	/** How many nodes the whole graph has. */
	nodes: number;
	part: GraphPart;
}

async function answer<T>(path: string, init?: RequestInit): Promise<T> {
	const response = await fetch(`/graph${path}`, init);
	if (!response.ok) throw new Error(`The server answered ${response.status}.`);
	return (await response.json()) as T;
}

export const opened = (): Promise<Opened> => answer('');

export const source: GraphSource = {
	expand: ({ id, shown, limit }, signal) =>
		answer<Grown>('/near', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ id: Number(id), shown: shown.map(Number), limit }),
			signal,
		}),
	paths: ({ from, to }, signal) =>
		answer<FoundPaths>(`/paths?${new URLSearchParams({ start: from, end: to })}`, { signal }),
};
