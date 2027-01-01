<script lang="ts">
	// A4 · Publish. Three honest surfaces in one card:
	//  1. the CONFIRM step states what lands and whose names travel BEFORE anything runs —
	//     accepted tasks contribute shapes, skipped tasks contribute one sentinel row each, and
	//     `annotated_by` / `reviewed_by` are written into every row (publish.py's contract);
	//  2. a RUNNING publish shows the saga's actual step (`publish_progress`, narrated by the saga
	//     itself), never just a spinner;
	//  3. `publish_failed` shows the recorded error, the step it died at and what stands in the
	//     lakehouse (the batches written), with a retry that reuses the same publish token and writes
	//     only the batches still missing (the saga's idempotency contract);
	//  4. a published project says whether the lakehouse's lineage holds the publish's run and inputs,
	//     as the annotator read it back from the provenance door.
	import { Badge } from '@ui-kit/core/badge';
	import { formatTime } from '#lib/dates.ts';
	import { counted } from '#lib/words.ts';
	import { Button } from '@ui-kit/core/button';
	import { Card } from '@ui-kit/core/card';
	import { Dialog } from '@ui-kit/core/dialog';
	import { Rocket, RotateCcw } from '@lucide/svelte';

	import { fireProjectEvent } from '#lib/api/projects.api.ts';
	import PersonName from '#lib/identity/PersonName.svelte';
	import { personName } from '#lib/identity/people.ts';
	import type { Contributor, People, Project, TaskListing } from '#lib/api/projects.types.ts';

	let {
		project,
		listing,
		contributors = [],
		people = {},
		canPublish,
		mayPublish = true,
		nowhere = null,
		onchanged,
	}: {
		project: Project;
		listing: TaskListing | null;
		/** Each person's part over every item: whose names travel with the published rows. */
		contributors?: readonly Contributor[];
		/** The contributors' names, and who published's. */
		people?: People;
		/** Whether `publish` is a legal event RIGHT NOW (from the backend's legal_events). */
		canPublish: boolean;
		/** Whether the READER holds `can_publish` on the project (the manager's role). */
		mayPublish?: boolean;
		/** Why this deployment has nowhere to publish to, or null where it has. */
		nowhere?: string | null;
		onchanged: () => void;
	} = $props();

	let confirmOpen = $state(false);
	let firing = $state(false);
	let error = $state('');

	/** Why the reader cannot publish now, or null when they can. */
	const reason = $derived.by((): string | null => {
		if (nowhere) return nowhere;
		if (!mayPublish) return 'Only a manager of the project publishes it.';
		if (!canPublish) return 'Close the labeling first, so that nothing more is sent to it.';
		return listing?.total === 0 ? 'The project has no items to publish.' : null;
	});

	const accepted = $derived(listing?.counts['accepted'] ?? 0);
	const skipped = $derived(listing?.counts['skipped'] ?? 0);
	const annotators = $derived(
		contributors.filter((c) => c.submitted > 0).map((c) => personName(c.principal, people)),
	);
	const written = $derived(
		project.pending_writes
			? project.pending_writes.planned.filter((batch) => batch.version != null)
			: [],
	);
	const reviewers = $derived(
		contributors.filter((c) => c.reviewed > 0).map((c) => personName(c.principal, people)),
	);

	async function fire(event: 'publish' | 'abandon_publish'): Promise<void> {
		if (firing) return;
		firing = true;
		error = '';
		const result = await fireProjectEvent({ projectId: project.project_id, event });
		firing = false;
		if (result.ok) {
			confirmOpen = false;
			onchanged();
		} else {
			error = result.detail;
		}
	}
</script>

{#snippet why(reason: string)}
	<p class="text-muted-foreground text-xs" id="publish-reason">{reason}</p>
{/snippet}

<Card class="flex flex-col gap-3 p-4">
	<div>
		<h3 class="text-lg">{nowhere ? 'Publish' : 'Publish to the lakehouse'}</h3>
		<p class="text-muted-foreground text-xs">
			The accepted labels are written as one new table in the lakehouse, once every item is accepted
			or skipped.
		</p>
	</div>
	<div class="flex flex-col gap-3 text-sm">
		{#if project.state === 'published' && project.published}
			<div class="flex flex-col gap-1">
				<p>
					<Badge variant="success">Published</Badge>
					<span class="ml-1 font-mono text-xs">{project.published.table_id}</span>
				</p>
				<p class="text-muted-foreground text-xs">
					{counted(project.published.rows, 'row')} · version {project.published.version} · by
					<PersonName principal={project.published.published_by} {people} />
				</p>
				{#if project.published.lineage?.holds}
					<p class="text-xs" data-testid="publish-lineage">
						<Badge variant="success">Lineage</Badge>
						The lakehouse records this publish's run on every version it wrote{project.published.lineage.inputs.length > 0
							? `, read from ${project.published.lineage.inputs.join(', ')}`
							: ''}.
					</p>
				{:else if project.published.lineage}
					<p class="text-xs" data-testid="publish-lineage">
						<Badge variant="warning">Lineage</Badge>
						{project.published.lineage.problem}
					</p>
				{:else}
					<p class="text-muted-foreground text-xs" data-testid="publish-lineage">
						The lakehouse's lineage of this publish has not been read back yet.
					</p>
				{/if}
			</div>
		{:else if project.state === 'publishing'}
			<div class="flex items-center gap-2">
				<Badge variant="warning">Publishing</Badge>
				<!-- The saga narrates its step onto the project document; this is that narration, not a
				     spinner. The page's poll keeps it current. -->
				<span class="text-muted-foreground text-xs">{project.publish_progress ?? 'starting…'}</span>
				{#if project.publish_progress_at}
					<!-- A live run renews its lease while any step runs and records each step as it starts, and
					     that a write waits for the lakehouse when it does; every call and wait is bounded, so a step
					     shown long ago ends, in the next one or in a failure the page then shows. -->
					<span class="text-muted-foreground text-xs" data-testid="publish-progress-at">
						since {formatTime(project.publish_progress_at)}
					</span>
				{/if}
			</div>
		{:else if project.state === 'publish_failed'}
			<div class="flex flex-col gap-2">
				<p>
					<Badge variant="destructive">Publish failed</Badge>
					{#if project.publish_progress}
						<span class="text-muted-foreground ml-1 text-xs">at: {project.publish_progress}</span>
					{/if}
				</p>
				<p class="text-destructive text-xs">{project.publish_error}</p>
				{#if project.pending_writes}
					<p class="text-muted-foreground text-xs" data-testid="publish-written">
						{written.length.toLocaleString()} of {counted(
							project.pending_writes.batches,
							'batch',
							'batches',
						)} written to
						<span class="font-mono">{project.pending_writes.table_id}</span>{written.length > 0
							? ` (version ${written[written.length - 1]?.version})`
							: ''}. A retry never writes those again.
					</p>
				{/if}
				<Button
					size="sm"
					class="w-fit"
					disabled={firing || reason !== null}
					aria-describedby={reason === null ? undefined : 'publish-reason'}
					onclick={() => void fire('publish')}
				>
					<RotateCcw class="size-3.5" /> Retry publish
				</Button>
				{#if reason !== null}{@render why(reason)}{/if}
				<p class="text-muted-foreground text-xs">
					A publish that cannot be resumed (the deployment publishes elsewhere now, or its batches
					would be sent otherwise) is abandoned: its partial table stays in the lakehouse, named
					below, and the next publish writes a new one.
				</p>
				<Button
					size="sm"
					variant="secondary"
					class="w-fit"
					disabled={firing || !mayPublish}
					aria-describedby={reason === null ? undefined : 'publish-reason'}
					onclick={() => void fire('abandon_publish')}
				>
					Abandon this publish
				</Button>
				{#if error}<p class="text-destructive text-xs">{error}</p>{/if}
			</div>
		{:else}
			<p class="text-muted-foreground text-xs">
				{(listing?.terminal ?? 0).toLocaleString()} of {counted(listing?.total ?? 0, 'item')}
				{listing?.terminal === 1 ? 'is' : 'are'} accepted or skipped.
			</p>
			<Button
				size="sm"
				class="w-fit"
				disabled={reason !== null}
				aria-describedby={reason === null ? undefined : 'publish-reason'}
				onclick={() => (confirmOpen = true)}
			>
				<Rocket class="size-3.5" /> Publish…
			</Button>
			{#if reason !== null}{@render why(reason)}{/if}
		{/if}
		{#if project.abandoned_publishes.length > 0}
			<div class="flex flex-col gap-1" data-testid="publish-abandoned">
				<p class="text-xs">Abandoned publishes</p>
				{#each project.abandoned_publishes as abandoned (abandoned.publish_id)}
					<p class="text-muted-foreground text-xs">
						<span class="font-mono">{abandoned.table_id}</span> — {abandoned.batches_written.toLocaleString()}
						of
						{counted(abandoned.batches, 'batch', 'batches')}{abandoned.version != null
							? `, version ${abandoned.version}`
							: ''}, never whole.
					</p>
				{/each}
			</div>
		{/if}
	</div>
</Card>

<Dialog.Root bind:open={confirmOpen}>
	<Dialog.Content class="sm:max-w-md">
		<Dialog.Title>Publish {project.title || project.slug}</Dialog.Title>
		<Dialog.Description>This is what lands, and whose names travel with it.</Dialog.Description>
		<div class="flex flex-col gap-2 text-sm">
			<p>
				The labels of {counted(accepted, 'accepted item')} are written. {counted(
					skipped,
					'skipped item',
				)}
				{skipped === 1 ? 'is' : 'are'} written as skipped, with no labels.
			</p>
			<p class="text-muted-foreground text-xs">
				Every row carries <span class="font-mono">annotated_by</span> and
				<span class="font-mono">reviewed_by</span> — annotated by
				{annotators.length > 0 ? annotators.join(', ') : 'nobody recorded'}; reviewed by {reviewers.length >
				0
					? reviewers.join(', ')
					: 'nobody (review waived or pending)'}.
			</p>
			<p class="text-muted-foreground text-xs">
				It lands as a new table in the lakehouse's annotations warehouse, written by the workbench
				and naming you as the person it is for.
			</p>
			{#if error}
				<p class="text-destructive text-sm">{error}</p>
			{/if}
		</div>
		<div class="flex justify-end gap-2">
			<Button variant="secondary" onclick={() => (confirmOpen = false)}>Cancel</Button>
			<Button disabled={firing} onclick={() => void fire('publish')}>
				{firing ? 'Publishing…' : 'Publish'}
			</Button>
		</div>
	</Dialog.Content>
</Dialog.Root>
