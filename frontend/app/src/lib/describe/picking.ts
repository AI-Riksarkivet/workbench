/**
 * What the schema's cards and list need to let a role be picked on them: the roles a column or a table could play, the
 * role being answered, and the pick itself. Null where the description is only read.
 */
import type { Field, Offer, Place } from './form.ts';

export interface Picking {
	/** The role being answered, or null. */
	role: Field | null;
	offers: (table: string, column: string | null) => Offer[];
	take: (offer: Offer) => void;
}

/** What is lit on the tables: where a role sits, and where else it could. */
export interface Lit {
	on: readonly Place[];
	could: readonly Place[];
}

/** Whether `places` names `column` of `table`, or the table itself (`column` null). */
export const placed = (places: readonly Place[], table: string, column: string | null): boolean =>
	places.some((place) => place.table === table && place.column === column);
