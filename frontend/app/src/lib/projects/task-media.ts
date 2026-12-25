/**
 * A task's picture: the signed link to the cell `taskMediaItem` names, from the page's one batched loader. Undefined
 * while it is being signed, and when the item names no cell or the viewer signs none for it, which the tile shows as the
 * media type's glyph.
 */
import { heldView } from '#lib/api/explore.api.ts';
import { mediaLinks } from '#lib/api/media.api.ts';
import { taskMediaItem } from './queue-view.ts';
import type { TaskDetail } from '#lib/api/projects.types.ts';

type Address = NonNullable<ReturnType<typeof taskMediaItem>>;

const linkOf = ({ dataset, item }: Address): string | undefined =>
	mediaLinks.link(dataset, item)?.url ?? undefined;

/** What a tile and the quick view show of the item: its frame's thumbnail where its own dataset declares one (`DatasetView.frameTileRole`).
 *  No frame is asked for until that dataset's descriptor is read, so none is loaded to be replaced; one that cannot be
 *  read costs the thumbnail alone. */
export function taskTileUrl(task: TaskDetail): string | undefined {
	const address = taskMediaItem(task);
	if (address?.item.role !== 'frame') return address === null ? undefined : linkOf(address);
	const view = heldView(address.dataset);
	if (view.current === undefined && view.error === undefined) return undefined;
	const role = view.current?.frameTileRole ?? 'frame';
	return linkOf({ ...address, item: { ...address.item, role } });
}
