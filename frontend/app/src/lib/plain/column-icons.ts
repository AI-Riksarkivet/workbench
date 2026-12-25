import {
	Binary,
	Braces,
	Calendar,
	CaseSensitive,
	Clock,
	File,
	FingerprintPattern,
	Hash,
	ToggleLeft,
	Waypoints,
} from '@lucide/svelte';
import type { ColumnView } from '#lib/api/datasets.api.ts';

const KIND_ICONS: Record<ColumnView['kind'], typeof Hash> = {
	text: CaseSensitive,
	integer: Hash,
	float: Hash,
	decimal: Hash,
	boolean: ToggleLeft,
	timestamp: Clock,
	date: Calendar,
	time: Clock,
	duration: Clock,
	uuid: FingerprintPattern,
	vector: Waypoints,
	json: Braces,
	binary: Binary,
	blob: File,
	other: Braces,
};

/** The mark a column's kind is told by at a glance, beside the kind in words where it is read out. */
export const kindIcon = (kind: string): typeof Hash =>
	(KIND_ICONS as Record<string, typeof Hash>)[kind] ?? Braces;
