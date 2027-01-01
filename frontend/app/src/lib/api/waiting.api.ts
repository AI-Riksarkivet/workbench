/** What waits for the reader across their projects, as the annotator counts it (`GET /waiting`): Home's one read. */
import * as v from 'valibot';
import { query } from '#lib/reads.svelte.ts';
import { readJSON } from './client.ts';
import { serviceUrl } from './services.ts';

const WaitingSchema = v.object({
	/** The projects with an item to label or to review, the one with the most first. */
	projects: v.array(
		v.object({
			project_id: v.string(),
			name: v.string(),
			tenant: v.string(),
			to_label: v.number(),
			to_review: v.number(),
		}),
	),
	/** The publishes running or failed of the projects the reader may publish. */
	publishes: v.array(
		v.object({
			project_id: v.string(),
			name: v.string(),
			tenant: v.string(),
			failed: v.boolean(),
		}),
	),
	/** Whether the store cut a list of projects at its maximum, so some may be left out. */
	truncated: v.boolean(),
});

export const waitingForMe = query(() =>
	readJSON(serviceUrl('annotator', '/waiting'), WaitingSchema, 'the annotator'),
);
