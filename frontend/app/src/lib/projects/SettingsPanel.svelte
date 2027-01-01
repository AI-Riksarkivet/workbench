<script lang="ts">
	// A project's settings, each with when it may still change said beside it (the annotator's rule,
	// `AnnotatorStore.update_settings`; the door decides): the title, description and instructions; whether review is
	// required and how long a claim lasts; the consensus; the judge, a model of the deployment's endpoint that judges
	// labels (ADR 0026); the sampling strategy that orders the queue and the model whose doubt it reads (ADR 0034); the
	// automatic acceptance of a model's confident proposals with a checked share (ADR 0031), with who last changed it and
	// when. Saved together, only what changed is sent.
	import { LONGEST, SHOWN } from '#lib/field-limits.ts';
	import { formatDateTime } from '#lib/dates.ts';
	import { Button } from '@ui-kit/core/button';
	import { Input } from '@ui-kit/core/input';
	import { NumberInput } from '@ui-kit/core/number-input';
	import { Select } from '@ui-kit/core/select';
	import { Switch } from '@ui-kit/core/switch';
	import { Textarea } from '@ui-kit/core/textarea';
	import { toast } from '@ui-kit/core/toast';

	import { judges, listModels, proposes } from '#lib/api/assist.api.ts';
	import { updateProjectSettings, type ProjectSettings } from '#lib/api/projects.api.ts';
	import { percent } from './auto-accept.ts';
	import { edited } from './edits.ts';
	import { personName } from '#lib/identity/people.ts';
	import { sentence } from './presentation.ts';
	import { STRATEGY_LABELS } from './sampling.ts';
	import type { People, Project, SamplingStrategy } from '#lib/api/projects.types.ts';

	let {
		project,
		people = {},
		mayManage,
		holdsItems,
	}: {
		project: Project;
		/** The names of the principals the project names, the principal itself where none is kept. */
		people?: People;
		mayManage: boolean;
		/** Whether any item was sent: the consensus is fixed from then on. */
		holdsItems: boolean;
	} = $props();

	/** The project as the door answered the last save, and the read it was saved over: it stands until the page has read
	 *  the project again, since that read may fail, or be overtaken by one that does. */
	let saved = $state.raw<{ answer: Project; over: Project } | null>(null);
	const latest = $derived(saved?.over === project ? saved.answer : project);
	/** The project's settings as they stand now, in the form's own units. */
	const stored = $derived({
		title: latest.title ?? '',
		description: latest.description ?? '',
		instructions: latest.instructions ?? '',
		reviewRequired: latest.review_required ?? true,
		leaseMinutes: Math.round((latest.lease_seconds ?? 1800) / 60),
		consensus: latest.consensus_n ?? 1,
		judgeModel: latest.judge_model ?? '',
		strategy: latest.sampling ?? 'off',
		samplingModel: latest.sampling_model ?? '',
		autoEnabled: latest.auto_accept.enabled,
		autoThreshold: latest.auto_accept.threshold,
		autoSampleRate: latest.auto_accept.sample_rate,
	});
	type Fields = typeof stored;
	/** What the reader changed, and nothing else. The project is read again while the form is open (a colleague saved, the
	 *  reader came back to the window): a field they left alone follows it, and a save never sends it back as it was. */
	let edits = $state.raw<Partial<Fields>>({});
	const form = $derived<Fields>({ ...stored, ...edits });
	function edit(change: Partial<Fields>): void {
		edits = edited(stored, edits, change);
	}
	let busy = $state(false);
	let refusal = $state<string | null>(null);

	const takesWork = $derived(project.state === 'draft' || project.state === 'labeling');
	const publishing = $derived(
		project.state === 'publishing' || project.state === 'published' || project.state === 'archived',
	);
	const editable = $derived(mayManage && !publishing);

	// THE JUDGES the deployment's endpoint serves (models that judge labels), read for a manager, who alone changes the
	// judge (the listing door asks `can_annotate`, which a reviewer may lack). A judge the project names that the endpoint
	// does not list now stays offered, so it can be seen and cleared.
	const modelsRead = $derived(mayManage ? listModels({ project: project.project_id }) : null);
	const models = $derived(modelsRead?.current?.ok ? modelsRead.current.data : null);
	const modelsFailure = $derived(
		modelsRead?.current && !modelsRead.current.ok ? modelsRead.current.detail : null,
	);
	const judgeOptions = $derived.by(() => {
		const offered = (models?.models ?? [])
			.filter(judges)
			.map((m) => ({ value: m.name, label: m.title ? `${m.title} (${m.name})` : m.name }));
		const named = stored.judgeModel;
		if (!named || offered.some((o) => o.value === named)) return offered;
		// Said not served only against a listing that was read: one never read (someone who cannot change the judge) or
		// refused says nothing of what the endpoint serves.
		const label = models !== null ? `${named} (not served by the model endpoint now)` : named;
		return [...offered, { value: named, label }];
	});

	// THE MODELS SAMPLING MAY ASK: those that propose something, whose confidence on an item is what its doubt is read
	// from. One the project names that the endpoint does not list stays offered, as the judge does.
	const samplerOptions = $derived.by(() => {
		const offered = (models?.models ?? [])
			.filter(proposes)
			.map((m) => ({ value: m.name, label: m.title ? `${m.title} (${m.name})` : m.name }));
		const named = stored.samplingModel;
		if (!named || offered.some((o) => o.value === named)) return offered;
		const label = models !== null ? `${named} (not served by the model endpoint now)` : named;
		return [...offered, { value: named, label }];
	});
	/** What each strategy does, said beside the choice. */
	const STRATEGY_SAID: Record<SamplingStrategy, string> = {
		off: 'The queue is in item order.',
		least_sure: 'The items the sampling model is least sure about come first.',
		least_alike:
			'The items least like those already labelled come first, by the dataset’s embeddings.',
		mix: 'The least sure and the least alike, taken in turn.',
	};

	const changes = $derived.by<ProjectSettings>(() => {
		const out: ProjectSettings = {};
		if (form.title !== stored.title) out.title = form.title;
		if (form.description !== stored.description) out.description = form.description;
		if (form.instructions !== stored.instructions) out.instructions = form.instructions;
		if (form.reviewRequired !== stored.reviewRequired) out.review_required = form.reviewRequired;
		if (form.leaseMinutes !== stored.leaseMinutes) out.lease_seconds = form.leaseMinutes * 60;
		if (form.consensus !== stored.consensus) out.consensus_n = form.consensus;
		if (form.judgeModel !== stored.judgeModel) out.judge_model = form.judgeModel;
		if (form.strategy !== stored.strategy) out.sampling = form.strategy;
		if (form.samplingModel !== stored.samplingModel) out.sampling_model = form.samplingModel;
		const auto: NonNullable<ProjectSettings['auto_accept']> = {};
		if (form.autoEnabled !== stored.autoEnabled) auto.enabled = form.autoEnabled;
		if (form.autoThreshold !== stored.autoThreshold) auto.threshold = form.autoThreshold;
		if (form.autoSampleRate !== stored.autoSampleRate) auto.sample_rate = form.autoSampleRate;
		if (Object.keys(auto).length > 0) out.auto_accept = auto;
		return out;
	});
	const dirty = $derived(Object.keys(changes).length > 0);
	/** Who last changed the automatic acceptance and when, as the project records it (the audit trail keeps each change). */
	const lastChanged = $derived.by(() => {
		const { set_by, set_at } = latest.auto_accept;
		if (!set_by) return 'Off unless a manager switches it on.';
		return `Last changed by ${personName(set_by, people)}${set_at ? ` on ${formatDateTime(set_at)}` : ''}.`;
	});

	async function save(): Promise<void> {
		if (busy || !dirty) return;
		busy = true;
		refusal = null;
		const sent = edits;
		const result = await updateProjectSettings({
			projectId: project.project_id,
			settings: changes,
		});
		busy = false;
		if (!result.ok) {
			refusal = result.detail;
			return;
		}
		saved = { answer: result.data, over: project };
		// The project holds what was sent; what the reader typed meanwhile is still theirs.
		const left = { ...edits };
		for (const field of Object.keys(sent) as (keyof Fields)[])
			if (left[field] === sent[field]) delete left[field];
		edits = left;
		toast.success('The settings are saved.');
	}
</script>

<form
	class="flex flex-col gap-3"
	data-testid="settings-form"
	onsubmit={(e) => {
		e.preventDefault();
		void save();
	}}
>
	<header class="flex items-baseline justify-between gap-3">
		<h3 class="text-lg">Project</h3>
		<span class="text-muted-foreground font-mono text-xs">{project.tenant} / {project.slug}</span>
	</header>
	{#if publishing}
		<p class="text-muted-foreground text-xs">
			This project's settings are fixed: a publish has started.
		</p>
	{:else if !mayManage}
		<p class="text-muted-foreground text-xs">Its managers change a project's settings.</p>
	{/if}
	<label class="flex flex-col gap-1 text-sm">
		Title
		<Input
			bind:value={() => form.title, (title) => edit({ title })}
			maxlength={LONGEST.title}
			{...SHOWN}
			disabled={!editable}
			data-testid="settings-title"
		/>
	</label>
	<label class="flex flex-col gap-1 text-sm">
		Description <span class="text-muted-foreground text-xs">What is labeled, and why.</span>
		<Textarea
			bind:value={() => form.description, (description) => edit({ description })}
			rows={2}
			maxlength={LONGEST.description}
			disabled={!editable}
		/>
	</label>
	<label class="flex flex-col gap-1 text-sm">
		Instructions <span class="text-muted-foreground text-xs"
			>How to label: shown to everyone who labels.</span
		>
		<Textarea
			bind:value={() => form.instructions, (instructions) => edit({ instructions })}
			rows={4}
			maxlength={LONGEST.instructions}
			disabled={!editable}
			data-testid="settings-instructions"
		/>
	</label>
	<p class="text-muted-foreground text-xs">
		Title, description and instructions change until a publish starts.
	</p>

	<div class="flex flex-col gap-2 border-t pt-3">
		<label class="flex items-center gap-2 text-sm" data-testid="settings-review">
			<Switch
				bind:checked={() => form.reviewRequired, (reviewRequired) => edit({ reviewRequired })}
				disabled={!editable || !takesWork}
			/>
			Every submission is reviewed before it is accepted
		</label>
		<label class="flex items-center gap-2 text-sm">
			A claim lasts
			<NumberInput
				required
				min={1}
				max={10080}
				bind:value={() => form.leaseMinutes, (leaseMinutes) => edit({ leaseMinutes })}
				disabled={!editable || !takesWork}
			/>
			minutes
		</label>
		<p class="text-muted-foreground text-xs">
			These change while the project takes work (draft or labeling). Items nobody has started take
			the new values; an item someone has claimed keeps the ones it was sent with.
		</p>
	</div>

	<div class="flex flex-col gap-2 border-t pt-3">
		<label class="flex items-center gap-2 text-sm">
			Each item is labeled independently by
			<NumberInput
				required
				min={1}
				max={5}
				bind:value={() => form.consensus, (consensus) => edit({ consensus })}
				disabled={!editable || holdsItems}
				data-testid="settings-consensus"
			/>
			{form.consensus === 1 ? 'person' : 'people'}
		</label>
		<p class="text-muted-foreground text-xs">
			{holdsItems
				? 'Fixed: items were sent, each made into this many copies.'
				: 'Changes until the first items are sent.'}
		</p>
	</div>

	<div class="flex flex-col gap-2 border-t pt-3">
		<div class="flex flex-col gap-1 text-sm" data-testid="settings-judge">
			Checking model
			<span class="text-muted-foreground text-xs">
				A model that reads each submitted item and flags the labels it disagrees with. It decides
				nothing: reviewers still accept or send back every item, the flagged ones first.
			</span>
			<Select
				bind:value={() => form.judgeModel, (judgeModel) => edit({ judgeModel })}
				ariaLabel="Checking model"
				disabled={!editable}
				options={[{ value: '', label: 'No checking model' }, ...judgeOptions]}
			/>
		</div>
		{#if modelsFailure !== null}
			<p class="text-destructive text-xs" data-testid="settings-judge-reason">
				The model endpoint's checking models could not be listed: {modelsFailure}
			</p>
		{:else if models !== null && !models.available}
			<p class="text-muted-foreground text-xs" data-testid="settings-judge-reason">
				{sentence(models.reason)}.
			</p>
		{:else if models !== null && judgeOptions.length === 0}
			<p class="text-muted-foreground text-xs" data-testid="settings-judge-reason">
				The model endpoint serves no model that checks labels.
			</p>
		{/if}
	</div>

	<div class="flex flex-col gap-2 border-t pt-3">
		<div class="flex flex-col gap-1 text-sm" data-testid="settings-sampling">
			Sampling
			<span class="text-muted-foreground text-xs">
				The order the Items and Label tabs serve the queue in, and what the send dialog proposes. It
				decides nothing: anyone may still label in any order.
			</span>
			<Select
				bind:value={() => form.strategy, (v) => edit({ strategy: v as SamplingStrategy })}
				ariaLabel="Sampling"
				disabled={!editable}
				options={(Object.keys(STRATEGY_LABELS) as SamplingStrategy[]).map((s) => ({
					value: s,
					label: STRATEGY_LABELS[s],
				}))}
			/>
			<span class="text-muted-foreground text-xs" data-testid="settings-sampling-said"
				>{STRATEGY_SAID[form.strategy]}</span
			>
		</div>
		<div class="flex flex-col gap-1 text-sm">
			Sampling model
			<span class="text-muted-foreground text-xs">
				A model that proposes labels: how unsure it is of an item is what least sure orders by.
			</span>
			<Select
				bind:value={() => form.samplingModel, (samplingModel) => edit({ samplingModel })}
				ariaLabel="Sampling model"
				disabled={!editable}
				options={[{ value: '', label: 'No model' }, ...samplerOptions]}
			/>
		</div>
		{#if models !== null && !models.available}
			<p class="text-muted-foreground text-xs" data-testid="settings-sampling-reason">
				{sentence(models.reason)}, so least sure orders only the items their dataset scores.
			</p>
		{/if}
		<p class="text-muted-foreground text-xs">Sampling changes until a publish starts.</p>
	</div>

	<div class="flex flex-col gap-2 border-t pt-3" data-testid="settings-auto-accept">
		<label class="flex items-center gap-2 text-sm" data-testid="settings-auto-accept-on">
			<Switch
				bind:checked={() => form.autoEnabled, (autoEnabled) => edit({ autoEnabled })}
				disabled={!editable}
			/>
			Accept a model's confident proposals with no person
		</label>
		<span class="text-muted-foreground text-xs">
			When every proposal a model makes on an item scores at or above the threshold, the item is
			accepted and each label is marked as accepted by the model. A share of those items, drawn at
			random, goes to review for a person to check.
		</span>
		<div class="flex flex-wrap items-center gap-4 text-sm">
			<label class="flex items-center gap-2">
				Threshold
				<NumberInput
					min={0}
					max={1}
					step={0.01}
					required
					bind:value={() => form.autoThreshold, (autoThreshold) => edit({ autoThreshold })}
					disabled={!editable}
					data-testid="settings-auto-threshold"
				/>
			</label>
			<label class="flex items-center gap-2">
				Share checked
				<NumberInput
					min={0}
					max={1}
					step={0.01}
					required
					bind:value={() => form.autoSampleRate, (autoSampleRate) => edit({ autoSampleRate })}
					disabled={!editable}
					data-testid="settings-auto-sample-rate"
				/>
				<span class="text-muted-foreground text-xs"
					>{percent(form.autoSampleRate)} of the items</span
				>
			</label>
		</div>
		<p class="text-muted-foreground text-xs" data-testid="settings-auto-accept-said">
			{lastChanged}
			Changes until a publish starts.
		</p>
	</div>

	{#if editable}
		<div class="flex items-center gap-3">
			<Button type="submit" size="sm" disabled={busy || !dirty} data-testid="settings-save">
				{busy ? 'Saving…' : 'Save the settings'}
			</Button>
			{#if refusal !== null}
				<span class="text-destructive text-sm" role="alert" data-testid="settings-notice"
					>{refusal}</span
				>
			{/if}
		</div>
	{/if}
</form>
