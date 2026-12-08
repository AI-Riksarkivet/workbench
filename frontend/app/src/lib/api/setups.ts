/**
 * A set-up as the viewer's derived doors take it (`viewer.api.v1.endpoints.derived_views`): the columns a person picked
 * to feed the Atlas, Graph or Tree of a table nobody stamped, sent as the door's query. A link and a stored view carry
 * one too (`#lib/plain/setup.ts`), validated against these before anything is sent.
 *
 * Pure, so its bounds are testable without a browser.
 */
import * as v from 'valibot';

/** The longest column name a set-up names (the viewer's own bound). */
const MAX_COLUMN = 256;

const Column = v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_COLUMN));
const Optional = v.optional(Column);

export const AtlasSetup = v.variant('place', [
	v.object({
		place: v.literal('columns'),
		x: Column,
		y: Column,
		color: Optional,
		label: Optional,
	}),
	v.object({ place: v.literal('vector'), vector: Column, color: Optional, label: Optional }),
]);
export type AtlasSetup = v.InferOutput<typeof AtlasSetup>;

export const GraphSetup = v.object({
	shape: v.picklist(['edges', 'self']),
	source: Column,
	target: Column,
	relation: Optional,
	weight: Optional,
	label: Optional,
	group: Optional,
});
export type GraphSetup = v.InferOutput<typeof GraphSetup>;

export const TreeSetup = v.variant('shape', [
	v.object({
		shape: v.literal('parent'),
		node: Column,
		parent: Column,
		label: Optional,
		size: Optional,
	}),
	v.object({
		shape: v.literal('path'),
		node: Column,
		separator: v.pipe(v.string(), v.minLength(1), v.maxLength(8)),
		size: Optional,
	}),
]);
export type TreeSetup = v.InferOutput<typeof TreeSetup>;

/** The query a derived door reads `setup` with. */
export function setupQuery(setup: AtlasSetup | GraphSetup | TreeSetup): URLSearchParams {
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(setup)) {
		if (key === 'place' || value === undefined) continue;
		params.set(key, String(value));
	}
	return params;
}
