<script lang="ts">
	// Other publish targets (ADR 0039): the project's accepted labels written besides the lakehouse, to an S3 location
	// the workbench was granted, as a Lance table or a Hugging Face–layout dataset. A manager names and removes the
	// targets; a publisher exports to one once the project is frozen, and the answer names the rows written and where.
	// A refusal (a location outside the grant, or one the store refuses) is the door's own words, shown as they are.
	import { Badge } from '@riksarkivet/ui/badge';
	import { Button } from '@riksarkivet/ui/button';
	import { Card } from '@riksarkivet/ui/card';
	import { Input } from '@riksarkivet/ui/input';
	import { Select } from '@riksarkivet/ui/select';
	import { Plus, RotateCcw, Trash2, Upload } from '@lucide/svelte';

	import {
		addExportTarget,
		exportToTarget,
		removeExportTarget,
		resumeExport,
	} from '#lib/api/projects.api.ts';
	import type { ExportKind, Project, ProjectExport } from './types.ts';

	let {
		project,
		mayManage = false,
		mayPublish = false,
		onchanged,
	}: {
		project: Project;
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
	let location = $state('');
	let busy = $state('');
	let error = $state('');
	let last = $state<ProjectExport | null>(null);

	const exportable = $derived(EXPORTABLE.has(project.state));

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
			addExportTarget({ projectId: project.project_id, kind, location: location.trim() }),
		);
		if (added) location = '';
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
		<h2 class="text-sm font-semibold">Other publish targets</h2>
		<p class="text-muted-foreground text-xs">
			The same rows the lakehouse publish writes, exported to an S3 location this deployment was
			granted: a Lance table, or a Hugging Face–layout dataset (a card and
			<span class="font-mono">data/train.lance</span>) that <span class="font-mono">datasets</span> loads.
			Nothing is pushed to the Hugging Face Hub.
		</p>
	</div>

	<ul class="flex flex-col gap-2 text-sm">
		{#each project.export_targets ?? [] as target (target.target_id)}
			<li class="flex flex-wrap items-center gap-2" data-testid="export-target">
				<Badge variant="secondary">{KIND_LABELS[target.kind]}</Badge>
				<span class="font-mono text-xs">{target.location}</span>
				<span class="ml-auto flex gap-2">
					<Button
						size="sm"
						disabled={!!busy || !mayPublish || !exportable}
						title={exportable ? undefined : 'A project is exported once it is frozen'}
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
									removeExportTarget({ projectId: project.project_id, targetId: target.target_id }),
								)}
						>
							<Trash2 class="size-3.5" />
						</Button>
					{/if}
				</span>
			</li>
		{:else}
			<li class="text-muted-foreground text-xs">No targets yet.</li>
		{/each}
	</ul>

	{#if mayManage}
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
			<Input
				bind:value={location}
				placeholder="s3://bucket/prefix"
				aria-label="Target location"
				class="h-8 w-72 font-mono"
				data-testid="export-target-location"
			/>
			<Button
				type="submit"
				size="sm"
				disabled={!!busy || !location.trim()}
				data-testid="add-export-target"
			>
				<Plus class="size-3.5" /> Add target
			</Button>
		</form>
	{/if}

	{#if error}
		<p class="text-destructive text-xs" role="alert" data-testid="export-error">{error}</p>
	{/if}
	{#if last && last.state === 'written'}
		<p class="text-xs" data-testid="export-result">
			<Badge variant="success">exported</Badge>
			{last.rows} rows written to <span class="font-mono">{last.uri}</span>
		</p>
	{/if}

	{#if recent.length > 0}
		<div class="flex flex-col gap-1">
			<h3 class="text-xs font-semibold">Recent exports</h3>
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
						{#if made.rows != null}<span class="text-muted-foreground">{made.rows} rows</span>{/if}
						<span class="text-muted-foreground">
							by {made.started_by}, {new Date(made.exported_at).toLocaleString()}
						</span>
						{#if made.state === 'failed'}
							<span class="text-destructive w-full">{made.error}</span>
						{:else if resumable(made)}
							<span class="text-muted-foreground w-full">The run writing this export stopped.</span>
						{/if}
						{#if resumable(made)}
							<Button
								size="sm"
								variant="outline"
								disabled={!!busy || !mayPublish}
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
