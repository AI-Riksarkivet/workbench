<script lang="ts">
	// What became of a project's model proposals, per model version (ADR 0028, ADR 0031): how many people kept as the
	// model made them, changed and kept, and removed, how many still wait, how many the project's automatic acceptance
	// took, and how often a person's check of an automatic acceptance overturned the model. Read from the annotator
	// (`GET /projects/{id}/models`), which counts them from the items' work as it is now.
	import { fetchModelOutcomes } from '#lib/api/projects.api.ts';
	import { percent } from './auto-accept.ts';

	let { projectId }: { projectId: string } = $props();

	const read = $derived(fetchModelOutcomes({ projectId }));
	const outcomes = $derived(read.current?.ok ? read.current.data.versions : null);
	const failure = $derived(read.current && !read.current.ok ? read.current.detail : null);
</script>

<section class="flex flex-col gap-2 border-t pt-3" data-testid="model-outcomes">
	<h2 class="text-muted-foreground text-xs font-medium uppercase">Models</h2>
	<p class="text-muted-foreground text-xs">
		What people did with each model version's proposals, and how often a person's check of an
		automatic acceptance overturned the model (sent the item back, or changed or removed a label it
		accepted). Accepted by model counts the labels it accepted that still stand: one a check
		overturned, or a manager reopened, is counted where people left it.
	</p>
	{#if failure !== null}
		<p class="text-destructive text-xs">The model counts could not be read: {failure}</p>
	{:else if outcomes === null}
		<p class="text-muted-foreground text-xs">Reading…</p>
	{:else if outcomes.length === 0}
		<p class="text-muted-foreground text-xs">No model has proposed anything in this project yet.</p>
	{:else}
		<table class="w-full text-sm">
			<thead class="text-muted-foreground text-left text-xs">
				<tr>
					<th class="py-1 font-medium">Model · version</th>
					<th class="py-1 text-right font-medium">Kept</th>
					<th class="py-1 text-right font-medium">Changed</th>
					<th class="py-1 text-right font-medium">Removed</th>
					<th class="py-1 text-right font-medium">Waiting</th>
					<th class="py-1 text-right font-medium" data-testid="outcome-auto-header"
						>Accepted by model (standing)</th
					>
					<th class="py-1 text-right font-medium">Checked</th>
					<th class="py-1 text-right font-medium">Overturned</th>
				</tr>
			</thead>
			<tbody>
				{#each outcomes as o (`${o.model}|${o.version}`)}
					<tr class="border-t" data-testid="model-outcome">
						<td class="py-1">
							{o.model}
							<span class="text-muted-foreground font-mono text-xs">{o.version || '—'}</span>
						</td>
						<td class="py-1 text-right tabular-nums" data-testid="outcome-kept">{o.kept}</td>
						<td class="py-1 text-right tabular-nums" data-testid="outcome-changed">{o.changed}</td>
						<td class="py-1 text-right tabular-nums" data-testid="outcome-removed">{o.removed}</td>
						<td class="py-1 text-right tabular-nums">{o.waiting}</td>
						<td class="py-1 text-right tabular-nums" data-testid="outcome-auto"
							>{o.accepted_automatically}</td
						>
						<td
							class="py-1 text-right tabular-nums"
							title="{o.checks_waiting} still to check"
							data-testid="outcome-checked">{o.checked}</td
						>
						<td class="py-1 text-right tabular-nums" data-testid="outcome-overturn-rate">
							{o.overturned} ({percent(o.overturn_rate)})
						</td>
					</tr>
				{/each}
			</tbody>
		</table>
	{/if}
</section>
