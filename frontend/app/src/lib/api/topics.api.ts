/**
 * The dataset's topic hierarchy, read from the viewer's `GET /api/topics` as the person: whether it is
 * built, and the nested tree the treemap and the flow draw.
 */
import * as v from 'valibot';
import { getTopics } from '@workbench/explorer-api';
import { query } from '#lib/reads.svelte.ts';
import { forgetOtherVersions, reading } from './reading.ts';

const topicTreeAt = query(v.object({ dataset: v.string(), at: v.string() }), () => getTopics());
forgetOtherVersions(topicTreeAt, (input) => input);

/** `dataset` keys the read (the client reads the active view's), and `at`, the versions the page reads it at
 *  (`./reading.ts`): a page read again at newer versions reads it again, and a read refused at older ones is not kept
 *  for it. */
export const topicTree = (dataset: string) => topicTreeAt({ dataset, at: reading.at(dataset) });
