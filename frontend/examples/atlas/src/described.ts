import type { PointShape } from '@workbench/atlas/points';

/** What `app.py` says of the table it serves. */
export interface Described {
	name: string;
	/** Which columns name and colour the points. */
	shape: PointShape;
	/** The columns whose spread can be read. */
	numbers: string[];
	/** Whether a document has a picture. */
	pictures: boolean;
}
