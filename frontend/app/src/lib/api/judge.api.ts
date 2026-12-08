/**
 * The judge door (ADR 0026): `POST /api/judge/<unit key>` asks the model a project names what it disagrees with among
 * the labels of one submitted item, and keeps the verdict; an item already judged answers the verdict kept and asks no
 * model. Addressed as the annotations and assist doors are: the unit's key in the path, its project, task and dataset
 * in the query. The annotator asks the judge in the caller's own request (the item's submitter, or someone who may
 * review it), so the app asks it when a submit lands and when a reviewer's list holds items no judge has read.
 *
 * A verdict decides nothing: the reviewer still accepts or sends back every item. The calls here are not a person's
 * writes, so none is recorded in their activity log. Every submit site calls `askJudgeAfterSubmit`
 * (`#lib/projects/judge.ts`) itself, so firing a transition never asks a judge unseen.
 */
import { writeJSON, type ApiResult } from './client.ts';
import { serviceUrl } from './services.ts';
import { JudgementSchema, type Judgement, type TaskDetail } from './projects.types.ts';

/** The item a judge reads: its task, its project and the unit it names. */
type Judged = Pick<TaskDetail, 'task_id' | 'project_id' | 'source'>;

/** The verdict on ``task``'s submission of now: the one kept, or the judge's answer, asked now and kept; ``signal``
 *  gives the ask up. */
export function requestJudgement(
	task: Judged,
	signal?: AbortSignal,
): Promise<ApiResult<Judgement>> {
	const key = task.source.keys[0] ?? '';
	const path = key.split('/').map(encodeURIComponent).join('/');
	const query = new URLSearchParams({ project: task.project_id, task: task.task_id });
	if (task.source.where) query.set('dataset', task.source.where);
	return writeJSON(
		serviceUrl('annotator', `/api/judge/${path}?${query}`),
		null,
		JudgementSchema,
		'the annotator',
		signal ? { signal } : {},
	);
}
