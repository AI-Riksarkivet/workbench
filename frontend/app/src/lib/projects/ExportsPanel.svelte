<script lang="ts">
	// Other publish targets (ADR 0039): the project's accepted labels written besides the lakehouse, to an S3 location
	// the workbench was granted, as a Lance table or a Hugging Face–layout dataset. A manager names and removes the
	// targets; a publisher exports to one once the project is frozen, and the answer names the rows written and where.
	// A target is offered only under a location this deployment was granted (the project read's `exports`): the person
	// picks one and may add a sub-prefix, so nobody guesses; with no store, the panel says so and offers no target. A
	// refusal (one the store makes) is the door's own words, shown as they are.
	import { Badge } from '@ui-kit/core/badge';
	import { formatDateTime } from '#lib/dates.ts';
	import { counted } from '#lib/words.ts';
	import { Button } from '@ui-kit/core/button';
	import { Card } from '@ui-kit/core/card';
	import { Input } from '@ui-kit/core/input';
	import { Select } from '@ui-kit/core/select';
	import { Plus, RotateCcw, Trash, Upload } from '@lucide/svelte';

	import {
		addExportTarget,
		exportToTarget,
		removeExportTarget,
		resumeExport,
	} from '#lib/api/projects.api.ts';
	import PersonName from '#lib/identity/PersonName.svelte';
	import type {
		ExportKind,
		ExportReach,
		People,
		Project,
		ProjectExport,
	} from '#lib/api/projects.types.ts';

	let {
		project,
		reach,
		people = {},
		settled = false,
		mayManage = false,
		mayPublish = false,
		onchanged,
	}: {
		project: Project;
		/** Whether this deployment can export, and the locations it was granted. */
		reach: ExportReach;
		/** The names of who exported. */
		people?: People;
		/** Whether every item is accepted or skipped: an export, like a publish, is taken only then. */
		settled?: boolean;
		/** Whether the reader holds `can_manage`: names and removes targets. */
		mayManage?: boolean;
		/** Whether the reader holds `can_publish`: exports. */
		mayPublish?: boolean;
		onchanged: () => void;
	} = $props();

	const KIND_LABELS: Record<ExportKind, string> = {
		lance: 'Lance table',
		huggingface: 'Hugging Face dataset',
	};
	const EXPORTABLE = new Set(['frozen', 'publishing', 'publish_failed', 'published']);

	let kind = $state<ExportKind>('lance');
	// The granted location the person picked, kept only while the deployment still grants it.
	let picked = $state('');
	let prefix = $state('');
	let busy = $state('');
	let error = $state('');
	let last = $state<ProjectExport | null>(null);

	const targets = $derived(project.export_targets ?? []);
	const frozen = $derived(EXPORTABLE.has(project.state));
	const exportable = $derived(reach.store && frozen && settled);
	const grant = $derived(reach.grants.includes(picked) ? picked : (reach.grants[0] ?? ''));
	/** The location a target is added at: the granted one, and beneath it the sub-prefix, its slashes trimmed. */
	const location = $derived.by(() => {
		const sub = prefix.trim().replace(/^\/+|\/+$/g, '');
		return sub ? `${grant}/${sub}` : grant;
	});

	/** Whether an export may be resumed: it failed, or the run writing it stopped renewing its lease. */
	function resumable(made: ProjectExport): boolean {
		if (made.state === 'failed') return true;
		return (
			made.state === 'writing' &&
			made.lease_until != null &&
			Date.parse(made.lease_until) < Date.now()
		);
	}
	const recent = $derived([...(project.exports ?? [])].reverse().slice(0, 5));

	async function run<T>(
		what: string,
		act: () => Promise<{ ok: true; data: T } | { ok: false; detail: string }>,
	): Promise<T | null> {
		if (busy) return null;
		busy = what;
		error = '';
		const result = await act();
		busy = '';
		if (!result.ok) {
			error = result.detail;
			onchanged();
			return null;
		}
		onchanged();
		return result.data;
	}

	async function add(): Promise<void> {
		const added = await run('add', () =>
			addExportTarget({ projectId: project.project_id, kind, location }),
		);
		if (added) prefix = '';
	}

	async function exportTo(targetId: string): Promise<void> {
		last = await run(targetId, () => exportToTarget({ projectId: project.project_id, targetId }));
	}

	async function resume(exportId: string): Promise<void> {
		last = await run(exportId, () => resumeExport({ projectId: project.project_id, exportId }));
	}
</script>

<Card class="flex flex-col gap-3 p-4" data-testid="exports-panel">
	<div>
		<h3 class="text-lg">Other publish targets</h3>
		{#if reach.store}
			<p class="text-muted-foreground text-xs">
				The same rows the lakehouse publish writes, exported to an S3 location this deployment was
				granted: a Lance table, or a Hugging Face–layout dataset (a card and
				<span class="font-mono">data/train.lance</span>) that
				<span class="font-mono">datasets</span> loads. Nothing is pushed to the Hugging Face Hub.
			</p>
		{/if}
	</div>

	{#if reach.store || targets.length > 0}
		<ul class="flex flex-col gap-2 text-sm">
			{#each targets ?? [] as target (target.target_id)}
				<li class="flex flex-wrap items-center gap-2" data-testid="export-target">
					<Badge variant="secondary">{KIND_LABELS[target.kind]}</Badge>
					<span class="font-mono text-xs">{target.location}</span>
					<span class="ml-auto flex gap-2">
						<Button
							size="sm"
							disabled={!!busy || !mayPublish || !exportable}
							title={reach.store && !frozen
								? 'A project is exported once its labeling is closed'
								: undefined}
							onclick={() => void exportTo(target.target_id)}
							data-testid="export-to-target"
						>
							<Upload class="size-3.5" />
							{busy === target.target_id ? 'Exporting…' : 'Export'}
						</Button>
						{#if mayManage}
							<Button
								size="sm"
								variant="ghost"
								aria-label="Remove target {target.location}"
								disabled={!!busy}
								onclick={() =>
									void run('remove', () =>
										removeExportTarget({
											projectId: project.project_id,
											targetId: target.target_id,
										}),
									)}
							>
								<Trash class="size-3.5" />
							</Button>
						{/if}
					</span>
				</li>
			{:else}
				<li class="text-muted-foreground text-xs">No targets yet.</li>
			{/each}
		</ul>
	{/if}

	{#if !reach.store}
		<p class="text-muted-foreground text-xs" data-testid="export-unavailable">
			Exports are not set up here: the workbench was given nowhere to write files.
		</p>
	{:else if reach.grants.length === 0}
		<p class="text-muted-foreground text-xs" data-testid="export-unavailable">
			Exports are not set up here: the workbench was given no place in its file store to write to.
		</p>
	{:else if mayManage}
		<form
			class="flex flex-wrap items-center gap-2"
			onsubmit={(e) => {
				e.preventDefault();
				void add();
			}}
		>
			<Select
				bind:value={kind}
				ariaLabel="Target kind"
				options={[
					{ value: 'lance', label: KIND_LABELS.lance },
					{ value: 'huggingface', label: KIND_LABELS.huggingface },
				]}
			/>
			<Select
				bind:value={() => grant, (value) => (picked = value)}
				ariaLabel="Granted location"
				options={reach.grants.map((g) => ({ value: g, label: g }))}
			/>
			<span class="text-muted-foreground">/</span>
			<Input
				bind:value={prefix}
				placeholder="sub-prefix (optional)"
				aria-label="Sub-prefix"
				class="w-56 font-mono"
				data-testid="export-target-prefix"
			/>
			<Button type="submit" disabled={!!busy} data-testid="add-export-target">
				<Plus class="size-3.5" /> Add target
			</Button>
		</form>
	{/if}

	{#if reach.store && frozen && !settled}
		<p class="text-muted-foreground text-xs" data-testid="export-unsettled">
			Every item must be accepted or skipped before the project is exported.
		</p>
	{/if}
	{#if error}
		<p class="text-destructive text-xs" role="alert" data-testid="export-error">{error}</p>
	{/if}
	{#if last?.state === 'written' && last.rows != null}
		<p class="text-xs" data-testid="export-result">
			<Badge variant="success">Exported</Badge>
			{counted(last.rows, 'row')} written to <span class="font-mono">{last.uri}</span>
		</p>
	{/if}

	{#if recent.length > 0}
		<div class="flex flex-col gap-1">
			<h4 class="text-base">Recent exports</h4>
			<ul class="flex flex-col gap-1 text-xs">
				{#each recent as made (made.export_id)}
					<li class="flex flex-wrap items-center gap-2" data-testid="export-record">
						<Badge
							variant={made.state === 'written'
								? 'success'
								: made.state === 'failed'
									? 'destructive'
									: 'warning'}>{made.state}</Badge
						>
						<span class="font-mono">{made.uri}</span>
						{#if made.rows != null}<span class="text-muted-foreground"
								>{counted(made.rows, 'row')}</span
							>{/if}
						<span class="text-muted-foreground">
							by <PersonName principal={made.started_by} {people} />, {formatDateTime(
								made.exported_at,
							)}
						</span>
						{#if made.state === 'failed'}
							<span class="text-destructive w-full">{made.error}</span>
						{:else if resumable(made)}
							<span class="text-muted-foreground w-full">The run writing this export stopped.</span>
						{/if}
						{#if resumable(made)}
							<Button
								size="sm"
								variant="secondary"
								disabled={!!busy || !mayPublish || !exportable}
								onclick={() => void resume(made.export_id)}
							>
								<RotateCcw class="size-3.5" /> Resume
							</Button>
						{/if}
					</li>
				{/each}
			</ul>
		</div>
	{/if}
</Card>
