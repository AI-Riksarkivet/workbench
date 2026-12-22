/**
 * One dataset's shared views as the views sidebar's state model calls them (`DockViews`, ADR 0022): the annotator's
 * `/views` doors (`#lib/api/views.api.ts`), each share sending the parts of a view a link opens with.
 */
import { listSharedViews, shareView, stopSharingView } from '#lib/api/views.api.ts';
import type { SharedViewsDoor } from './views.svelte.ts';

/** The shared views of ``dataset``. */
export function sharedViewsOf(dataset: string): SharedViewsDoor {
	return {
		list: () => listSharedViews(dataset),
		share: (name, snapshot) =>
			shareView({
				dataset,
				name,
				snapshot: {
					layout: snapshot.layout,
					table: snapshot.table,
					setups: snapshot.setups,
					q: snapshot.q,
					node: snapshot.node,
					filters: snapshot.filters,
				},
			}),
		stop: (viewId, name) => stopSharingView({ viewId, name }),
	};
}
