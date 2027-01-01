<script lang="ts">
	// Other publish targets (ADR 0039): the project's accepted labels written besides the lakehouse, to an S3 location
	// the workbench was granted, as a Lance table or a Hugging Face–layout dataset. A manager names and removes the
	// targets; a publisher exports to one once the project is frozen. An export is written in the background, and its
	// record says how far it came and how it ended; the page reads it again while one is being written. One at a time is
	// written to a place.
	// A target is offered only under a location this deployment was granted (the project read's `exports`): the person
	// picks one and may add a sub-prefix, so nobody guesses; with no store, the panel says so and offers no target. A
	// refusal (one the store makes) is the door's own words, shown as they are.
	import { Badge } from '@ui-kit/core/badge';
	import { formatDateTime } from '#lib/dates.ts';
	import { counted } from '#lib/words.ts';
	import { Button } from '@ui-kit/core/button';
	import { Card } from '@ui-kit/core/card';
	import { GatedAction } from '@ui-kit/core/gated-action';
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
		exports,
		people = {},
		items = null,
		settled = false,
		mayManage = false,
		mayPublish = false,
		onchanged,
	}: {
		project: Project;
		/** Whether this deployment can export, and the locations it was granted. */
		reach: ExportReach;
		/** The project's latest exports, oldest first. */
		exports: readonly ProjectExport[];
		/** The names of who exported. */
		people?: People;
		/** How many items the project holds; null until they are counted. */
		items?: number | null;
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

	const targets = $derived(project.export_targets ?? []);
	const frozen = $derived(EXPORTABLE.has(project.state));
	/** Why nothing is exported now, whatever the place, or null where it may be. */
	const reason = $derived.by((): string | null => {
		if (!mayPublish) return 'Only a manager of the project exports it.';
		if (!frozen) return 'Close the labeling first, so that nothing more is sent to it.';
		if (items === 0) return 'The project has no items to export.';
		return settled
			? null
			: 'Every item must be accepted or skipped before the project is exported.';
	});
	/** Why nothing is exported to this one place now: another export is being written there, in the door's own words. */
	function taken(place: { kind: ExportKind; location: string }): string | null {
		const writing = exports.some(
			(made) =>
				made.state === 'writing' && made.kind === place.kind && made.location === place.location,
		);
		return writing
			? 'An export to this place is being written now. Wait until it ends, then export again.'
			: null;
	}
	const grant = $derived(reach.grants.includes(picked) ? picked : (reach.grants[0] ?? ''));
	/** The location a target is added at: the granted one, and beneath it the sub-prefix, its slashes trimmed. */
	const location = $derived.by(() => {
		const sub = prefix.trim().replace(/^\/+|\/+$/g, '');
		return sub ? `${grant}/${sub}` : grant;
	});

	const STANDS: Record<
		ProjectExport['state'],
		{ word: string; variant: 'success' | 'destructive' | 'warning' }
	> = {
		writing: { word: 'Exporting', variant: 'warning' },
		written: { word: 'Exported', variant: 'success' },
		failed: { word: 'Export failed', variant: 'destructive' },
	};

	/** How far an export has come, or what it wrote: its batches are cut once every item was read. */
	function progress(made: ProjectExport): string {
		if (made.state === 'failed') return made.error ?? '';
		if (made.state === 'written') return counted(made.rows ?? 0, 'row');
		if (made.batches > 0)
			return `${made.batches_written.toLocaleString()} of ${counted(made.batches, 'batch', 'batches')} written`;
		return made.items == null
			? 'Reading the items'
			: `Reading the items: ${made.items_read.toLocaleString()} of ${made.items.toLocaleString()}`;
	}
	const recent = $derived([...exports].reverse());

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

	// The record a press of Export or Resume brought, which takes the focus: the button goes, or is refused from then on,
	// and the focus would fall to the page.
	let brought = $state<{ exportId: string; by: HTMLElement } | null>(null);

	async function exportTo(targetId: string, by: HTMLElement): Promise<void> {
		const made = await run(targetId, () =>
			exportToTarget({ projectId: project.project_id, targetId }),
		);
		if (made) brought = { exportId: made.export_id, by };
	}

	async function resume(exportId: string, by: HTMLElement): Promise<void> {
		const made = await run(exportId, () =>
			resumeExport({ projectId: project.project_id, exportId }),
		);
		if (made) brought = { exportId: made.export_id, by };
	}

	/** Give the record the focus its button had, and take it from nowhere else the reader went meanwhile. */
	function takesFocus(exportId: string) {
		return (row: HTMLElement) => {
			if (brought?.exportId !== exportId) return;
			const { by } = brought;
			brought = null;
			const at = document.activeElement;
			if (at === by || at === null || at === document.body) row.focus();
		};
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
						{#if reach.store}
							{@const why = reason ?? taken(target)}
							<GatedAction allowed={why === null} reason={why ?? ''}>
								<Button
									size="sm"
									aria-disabled={why !== null || !!busy || undefined}
									onclick={(e) => void exportTo(target.target_id, e.currentTarget as HTMLElement)}
									data-testid="export-to-target"
								>
									<Upload class="size-3.5" />
									Export
								</Button>
							</GatedAction>
						{/if}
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

	{#if reach.store && reason !== null && (targets.length > 0 || items === 0)}
		<p class="text-muted-foreground text-xs" data-testid="export-refused">{reason}</p>
	{/if}
	{#if error}
		<p class="text-destructive text-xs" role="alert" data-testid="export-error">{error}</p>
	{/if}

	{#if recent.length > 0}
		<div class="flex flex-col gap-1">
			<h4 class="text-base">Recent exports</h4>
			<!-- What became of the latest export, said once to a screen reader when it changes. -->
			<p class="sr-only" role="status">{recent[0] ? STANDS[recent[0].state].word : ''}</p>
			<ul class="flex flex-col gap-2 text-xs">
				{#each recent as made (made.export_id)}
					<!-- Two lines for all but the longest reasons, whether or not it is resumed, so the list stays where it is as it goes on. -->
					<li
						class="flex items-center gap-3"
						tabindex="-1"
						data-testid="export-record"
						{@attach takesFocus(made.export_id)}
					>
						<div class="flex min-w-0 flex-1 flex-col gap-0.5">
							<div class="flex items-center gap-2">
								<Badge variant={STANDS[made.state].variant}>{STANDS[made.state].word}</Badge>
								<span class="min-w-0 flex-1 truncate font-mono" title={made.uri}>{made.uri}</span>
								<span class="text-muted-foreground shrink-0">
									by <PersonName principal={made.started_by} {people} />, {formatDateTime(made.exported_at)}{#if made.resumed_by}, resumed by <PersonName principal={made.resumed_by} {people} />{/if}
								</span>
							</div>
							<p
								class="wrap-anywhere {made.state === 'failed'
									? 'text-destructive'
									: 'text-muted-foreground'}"
								data-testid="export-progress"
							>
								{progress(made)}
							</p>
						</div>
						{#if made.state === 'failed' && made.resumable}
							{@const why = reason ?? taken(made)}
							<GatedAction allowed={why === null} reason={why ?? ''}>
								<Button
									size="sm"
									variant="secondary"
									aria-disabled={why !== null || !!busy || undefined}
									onclick={(e) => void resume(made.export_id, e.currentTarget as HTMLElement)}
								>
									<RotateCcw class="size-3.5" /> Resume
								</Button>
							</GatedAction>
						{/if}
					</li>
				{/each}
			</ul>
		</div>
	{/if}
</Card>
