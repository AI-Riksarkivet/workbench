/**
 * A model's answer as the rows it is saved as: each proposal a `prediction` row from `model:<name>`, naming the model's
 * version and the proposal's score, under the id the annotator issued it with: the save refuses a model's row it did not
 * issue (`annotator.projects.issued`).
 * The canvas (`controller.assist`) and the Label grid (`label-run.askEach`) save an answer this one way.
 */
import { canonicalShapeType } from '@workbench/labeling/shape-types';
import type { InsertRow } from '@workbench/labeling/annotations-client';
import { layerNow } from '#lib/api/annotations.api.ts';
import type { AssistAnswer, AssistProposal } from '#lib/api/assist.api.ts';
import type { ApiResult } from '#lib/api/client.ts';

/** The `source` a model's rows are saved under. */
export const modelSource = (model: string): string => `model:${model}`;

/** The ids of the proposals among ``rows`` that ``source`` made and nobody kept or removed yet: what a new answer of
 *  the same model replaces. */
export function proposalsFrom(
	rows: Iterable<{ id: unknown; status: unknown; source: unknown }>,
	source: string,
): string[] {
	const ids: string[] = [];
	for (const row of rows)
		if (row.status === 'prediction' && row.source === source) ids.push(String(row.id));
	return ids;
}

/** The ids of the proposals that ``source`` (a model, `modelSource`) made on the work of the unit at ``url`` (its
 *  annotations door) and nobody kept or removed, read until ``signal`` aborts. */
export async function proposalsOf(
	url: string,
	source: string,
	signal: AbortSignal,
): Promise<ApiResult<{ ids: string[] }>> {
	const now = await layerNow(url, signal);
	if (!now.ok) return now;
	return { ok: true, data: { ids: proposalsFrom(now.data.table.toArray(), source) } };
}

/** The fields of the row ``proposal`` of ``answer`` is saved as, for `makeInsertRow`: under the id the annotator issued
 *  it with, which is what makes the row a model's proposal rather than a claim to be one. */
export function proposalFields(
	answer: Pick<AssistAnswer, 'model' | 'version'>,
	proposal: AssistProposal,
): Partial<InsertRow> & { shape_type: string } {
	return {
		id: proposal.id,
		shape_type: canonicalShapeType(proposal.shape_type) ?? proposal.shape_type,
		x: proposal.x,
		y: proposal.y,
		width: proposal.width,
		height: proposal.height,
		polygon: proposal.polygon,
		label: proposal.label,
		text: proposal.text,
		status: 'prediction',
		source: modelSource(answer.model),
		model_version: answer.version,
		confidence: proposal.score,
	};
}
