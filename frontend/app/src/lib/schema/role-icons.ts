/** Each role's icon, which a table's card and its row of the list open with. */
import {
	AudioLines,
	Boxes,
	FileText,
	Gauge,
	Images,
	ListTree,
	Map as MapIcon,
	MessageSquareQuote,
	Rows3,
	Shapes,
	Share2,
	Table2,
	TextQuote,
} from '@lucide/svelte';
import type { SchemaTable } from '#lib/api/datasets.api.ts';
import type { IconComponent } from '#lib/shell/nav-config.ts';

const ROLE_ICONS: Readonly<Record<SchemaTable['roles'][number]['role'], IconComponent>> = {
	documents: FileText,
	items: Rows3,
	vectors: Boxes,
	atlas: MapIcon,
	frames: Images,
	turns: AudioLines,
	topics: ListTree,
	entities: Shapes,
	relationships: Share2,
	mentions: MessageSquareQuote,
	passages: TextQuote,
	scores: Gauge,
	embeddings: Boxes,
};

/** The icon of the role a table is known by, or a table's where it plays none. */
export const tableIcon = (table: SchemaTable): IconComponent => {
	const role = table.roles[0]?.role;
	return role === undefined ? Table2 : ROLE_ICONS[role];
};
