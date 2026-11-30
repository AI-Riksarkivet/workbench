<script lang="ts">
	/**
	 * "Describe this dataset": the form a person answers to say what a plain dataset's tables hold, built from what the
	 * tables tell (`#lib/describe/form.ts`). Four groups, in order: what is asked (the person chooses), what is
	 * suggested (filled in where one candidate fits, to confirm or change), what else the tables hold (frames, word
	 * alignments, speaker turns, a topic tree, a knowledge graph: each chosen, confirmed or shown as its state gives it),
	 * and what the tables state (shown, never asked, closed until opened). A detail ticked is shown under a label the
	 * person may edit. It opens only for a reader the annotator says may set the description
	 * (`descriptorStanding`), pre-filled from the answers of the record a person set. The save is the annotator's to
	 * judge all the same: a refused answer is marked on its choice, a save that lost a race with another (409) reads the
	 * record and the suggestion again, any other refusal is said as the door says it, and the answers stay as the
	 * person left them.
	 *
	 * A dataset its pipeline or the deployment describes is shown read-only: that description is used, and a person's
	 * would never be.
	 */
	import { Button } from '@riksarkivet/ui/button';
	import { Checkbox } from '@riksarkivet/ui/checkbox';
	import { Dialog } from '@riksarkivet/ui/dialog';
	import { Input } from '@riksarkivet/ui/input';
	import { RadioGroup } from '@riksarkivet/ui/radio-group';
	import { Select } from '@riksarkivet/ui/select';
	import {
		descriptorStanding,
		descriptorSuggestion,
		setDescriptor,
		type Answers,
		type DeclaredBy,
	} from '#lib/api/descriptors.api.ts';
	import {
		answer,
		columnsAnswer,
		describeForm,
		labelAnswer,
		optionAnswer,
		requestBody,
		type Field,
	} from './form.ts';
	import { failureText } from '#lib/failure.ts';
	import { describing, personal } from './describe.svelte.ts';

	let { dataset, declaredBy }: { dataset: string; declaredBy: DeclaredBy | null } = $props();

	/** A choice of more options than this is a list to pick from rather than buttons. */
	const RADIO_MAX = 5;

	const open = $derived(describing.open === dataset);
	const read = $derived(open ? descriptorSuggestion(dataset) : null);
	const suggestion = $derived(read?.current ?? null);
	const readOnly = $derived(!personal(declaredBy));
	const standingRead = $derived(open && !readOnly ? descriptorStanding(dataset) : null);
	const standing = $derived(standingRead?.current ?? null);
	/** What the person answered in this dialog; until they answer anything, what the record a person set holds. */
	let given = $state<Answers | null>(null);
	const answers = $derived(given ?? standing?.record?.answers ?? {});
	/** The tables the reader may write: a candidate naming another is shown unavailable, with why. */
	const writable = $derived(readOnly ? null : (standing?.writable ?? null));
	const form = $derived(
		suggestion && (readOnly || standing) ? describeForm(suggestion, answers, writable) : null,
	);

	let saving = $state(false);
	/** Why the last save was refused, and the choice it names when it names one the form shows. */
	let refusal = $state<{ detail: string; choice: string | null } | null>(null);

	function set(path: string, value: Answers[string]): void {
		given = answer(answers, path, value);
		if (refusal?.choice === path) refusal = null;
	}

	function pick(field: Field, option: string): void {
		set(field.path, optionAnswer(field, option));
	}

	function tick(field: Field & { kind: 'many' }, column: string, on: boolean): void {
		const columns = on ? [...field.value, column] : field.value.filter((c) => c !== column);
		set(field.path, columnsAnswer(field, columns));
	}

	function relabel(field: Field & { kind: 'many' }, column: string, label: string): void {
		set(field.path, labelAnswer(field, column, label));
	}

	function toggle(next: boolean): void {
		describing.open = next ? dataset : null;
		if (!next) {
			given = null;
			refusal = null;
		}
	}

	async function save(): Promise<void> {
		if (!suggestion || !form || form.missing.length > 0 || saving) return;
		saving = true;
		refusal = null;
		const result = await setDescriptor({
			dataset,
			answers: requestBody(suggestion, answers, writable).answers,
		});
		if (!result.ok) {
			const choice = result.extensions?.choice;
			if (result.status === 409) {
				// Another description stands in the way: one saved or cleared meanwhile, or one this reader may not see (the
				// door answers both alike). What this form was built from is read again, over the person's answers, which stay.
				given = answers;
				await Promise.allSettled([read?.refresh(), standingRead?.refresh()]);
				refusal = {
					detail:
						'This description could not be saved: the dataset’s description changed while you were editing, or one you cannot see is in place. It has been read again and your answers are kept: check what it shows now, and save again.',
					choice: null,
				};
			} else
				refusal = { detail: result.detail, choice: typeof choice === 'string' ? choice : null };
			saving = false;
			return;
		}
		await describing.changed(dataset);
		saving = false;
		given = null;
	}

	const shown = (f: Field): boolean => refusal?.choice === f.path;
	const remaining = (n: number): string => `${n} required choice${n === 1 ? '' : 's'} left`;
	/** Whether the refusal names a choice this form shows; one it does not is said above the save. */
	const marked = $derived(
		!!form &&
			!!refusal?.choice &&
			[...form.asked, ...form.suggested].some((f) => f.path === refusal?.choice),
	);
</script>

{#snippet control(field: Field)}
	{@const id = `describe-${field.path.replaceAll('.', '-')}`}
	{@const invalid = shown(field)}
	{#if field.kind === 'one'}
		<fieldset
			class="flex flex-col gap-1"
			aria-describedby={invalid ? `${id}-error` : undefined}
			data-choice={field.path}
		>
			<legend class="text-foreground text-sm font-medium">
				{field.title}{#if field.required}<span class="text-muted-foreground ml-1 font-normal">
						· required</span
					>{/if}
			</legend>
			{#if field.reason}<p class="text-muted-foreground text-xs">{field.reason}</p>{/if}
			{#if field.options.length <= RADIO_MAX}
				<RadioGroup
					bind:value={() => field.value ?? '', (v) => pick(field, v)}
					options={field.options}
				/>
			{:else}
				<Select
					bind:value={() => field.value ?? '', (v) => pick(field, v)}
					options={field.options}
					ariaLabel={field.title}
					placeholder="Choose one"
				/>
			{/if}
			{#if field.unavailable.length > 0}
				<ul class="flex flex-col gap-0.5" aria-label="{field.title}: not available to you">
					{#each field.unavailable as option (option.label)}
						<li class="text-muted-foreground text-xs opacity-60" data-unavailable>
							<span class="font-mono line-through">{option.label}</span> · {option.reason}
						</li>
					{/each}
				</ul>
			{/if}
			{#if invalid}
				<p id="{id}-error" class="text-destructive text-xs" role="alert">{refusal?.detail}</p>
			{/if}
		</fieldset>
	{:else if field.kind === 'many'}
		<fieldset
			class="flex flex-col gap-1"
			aria-describedby={invalid ? `${id}-error` : undefined}
			data-choice={field.path}
		>
			<legend class="text-foreground text-sm font-medium">
				{field.title}{#if field.required}<span class="text-muted-foreground ml-1 font-normal">
						· required</span
					>{/if}
			</legend>
			{#if field.reason}<p class="text-muted-foreground text-xs">{field.reason}</p>{/if}
			{#if field.options.length === 0}
				<p class="text-muted-foreground text-xs">No column of this table fits.</p>
			{/if}
			<div class="flex flex-wrap gap-x-4 gap-y-1">
				{#each field.options as option (option.value)}
					<label class="flex items-center gap-2 text-xs">
						<Checkbox
							checked={field.value.includes(option.value)}
							onCheckedChange={(on) => tick(field, option.value, on)}
						/>
						<span class="font-mono">{option.label}</span>
					</label>
				{/each}
			</div>
			{#if field.labels && field.value.length > 0}
				{@const labels = field.labels}
				<div class="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1">
					{#each field.value as column (column)}
						<label for="{id}-label-{column}" class="font-mono text-xs">{column}</label>
						<Input
							id="{id}-label-{column}"
							value={labels[column] ?? column}
							oninput={(e: Event) =>
								relabel(field, column, (e.currentTarget as HTMLInputElement).value)}
							aria-label="Label shown for {column}"
							maxlength={128}
						/>
					{/each}
				</div>
			{/if}
			{#if invalid}
				<p id="{id}-error" class="text-destructive text-xs" role="alert">{refusal?.detail}</p>
			{/if}
		</fieldset>
	{:else if field.kind === 'model'}
		<div class="flex flex-col gap-1" data-choice={field.path}>
			<label for={id} class="text-foreground text-sm font-medium">
				{field.title}{#if field.required}<span class="text-muted-foreground ml-1 font-normal">
						· required</span
					>{:else}<span class="text-muted-foreground ml-1 font-normal"> · optional</span>{/if}
			</label>
			{#if field.reason}<p class="text-muted-foreground text-xs">{field.reason}</p>{/if}
			{#if field.note}<p id="{id}-note" class="text-xs" data-testid="model-note">
					{field.note}
				</p>{/if}
			<Input
				{id}
				value={field.value}
				oninput={(e: Event) => set(field.path, (e.currentTarget as HTMLInputElement).value)}
				placeholder="The model’s name and version"
				maxlength={256}
				aria-invalid={invalid}
				aria-describedby={invalid ? `${id}-error` : field.note ? `${id}-note` : undefined}
			/>
			{#if invalid}
				<p id="{id}-error" class="text-destructive text-xs" role="alert">{refusal?.detail}</p>
			{/if}
		</div>
	{/if}
{/snippet}

<Dialog.Root bind:open={() => open, toggle}>
	<Dialog.Content class="max-h-[90vh] overflow-y-auto sm:max-w-2xl" data-testid="describe-dataset">
		<Dialog.Title
			>{readOnly ? 'How this dataset is described' : 'Describe this dataset'}</Dialog.Title
		>
		<Dialog.Description>
			{#if declaredBy === 'stamp'}
				The pipeline that wrote <span class="font-mono break-all">{dataset}</span> describes it, in the
				stamp it left on its tables. That description is used, so it is shown here and cannot be set.
			{:else if declaredBy === 'file'}
				The deployment describes <span class="font-mono break-all">{dataset}</span>, in its
				descriptor file. That description is used, so it is shown here and cannot be set.
			{:else}
				Say what the tables of <span class="font-mono break-all">{dataset}</span> hold, so it is explored
				as media and its rows can be sent to a project. Everyone who may read it sees it so. Only someone
				who may write every table it names may set it.
			{/if}
		</Dialog.Description>

		{#if read?.error && !suggestion}
			<p class="text-destructive text-sm" role="alert">
				What the tables tell could not be read: {failureText(read.error)}
			</p>
		{:else if standingRead?.error && !standing}
			<p class="text-destructive text-sm" role="alert">
				Whether you may describe it could not be read: {failureText(standingRead.error)}
			</p>
		{:else if standing && !standing.may_set}
			<p class="text-sm" role="alert" data-testid="describe-refused">{standing.refusal}</p>
		{:else if !form}
			<p class="text-muted-foreground text-sm" role="status">Reading the tables…</p>
		{:else}
			<form
				class="flex flex-col gap-5"
				onsubmit={(e) => {
					e.preventDefault();
					void save();
				}}
			>
				{#if !readOnly && form.blocked}
					<p class="text-sm" role="alert" data-testid="describe-blocked">{form.blocked}</p>
				{/if}
				{#if !readOnly}
					<section class="part asked" aria-labelledby="describe-asked">
						<h3 id="describe-asked" class="text-sm font-semibold">Asked: choose these</h3>
						{#if form.asked.length === 0}
							<p class="text-muted-foreground text-xs">
								Nothing to choose: the tables tell everything a description needs.
							</p>
						{/if}
						{#each form.asked as field (field.path)}
							{@render control(field)}
						{/each}
					</section>
					<section class="part suggested" aria-labelledby="describe-suggested">
						<h3 id="describe-suggested" class="text-sm font-semibold">
							Suggested: one candidate fits each
						</h3>
						{#if form.suggested.length === 0}
							<p class="text-muted-foreground text-xs">Nothing is suggested.</p>
						{/if}
						{#each form.suggested as field (field.path)}
							{@render control(field)}
						{/each}
					</section>
				{/if}
				<section class="part capabilities" aria-labelledby="describe-capabilities">
					<h3 id="describe-capabilities" class="text-sm font-semibold">
						What else the tables hold
					</h3>
					{#each form.capabilities as field (field.path)}
						{#if field.kind === 'fact'}
							<p class="text-xs" data-choice={field.path}>
								<span class="text-muted-foreground">{field.title}:</span>
								<span class="font-mono break-words">{field.text}</span>
							</p>
						{:else}
							{@render control(field)}
						{/if}
					{/each}
				</section>
				<details class="part stated" open={readOnly}>
					<summary class="cursor-pointer text-sm font-semibold">
						{readOnly ? 'The description' : 'Read from the tables'} ({form.stated.length})
					</summary>
					<dl class="mt-2 grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-x-4 gap-y-2 text-xs">
						{#each form.stated as field (field.path)}
							{#if field.kind === 'fact'}
								<dt class="text-muted-foreground">{field.title}</dt>
								<dd class="m-0">
									<span class="font-mono break-words">{field.text}</span>
									{#if field.state !== 'absent'}
										<span class="text-muted-foreground block">
											{field.by === 'lance'
												? 'Lance states it.'
												: field.by === 'descriptor'
													? 'Its description states it.'
													: 'Named so in the table.'}
											{#if field.reason && field.by !== 'descriptor'}{field.reason}{/if}
										</span>
									{/if}
								</dd>
							{/if}
						{/each}
					</dl>
				</details>
				{#if !readOnly}
					{#if refusal && !marked}
						<p
							class="text-destructive text-sm break-words"
							role="alert"
							data-testid="describe-refused"
						>
							{refusal.detail}
						</p>
					{/if}
					<div class="flex flex-wrap items-center gap-3">
						<Button
							type="submit"
							disabled={saving || form.missing.length > 0}
							aria-describedby="describe-remaining"
						>
							{saving ? 'Saving…' : 'Save description'}
						</Button>
						<p id="describe-remaining" class="text-muted-foreground text-xs" aria-live="polite">
							{#if form.missing.length > 0}
								{remaining(form.missing.length)}: {form.missing.join(', ')}
							{:else}
								Every required choice is answered.
							{/if}
						</p>
					</div>
				{/if}
			</form>
		{/if}
	</Dialog.Content>
</Dialog.Root>

<style>
	.part {
		display: flex;
		flex-direction: column;
		gap: 0.875rem;
		padding: 0.75rem 0.875rem;
		border-left: 3px solid var(--border);
	}
	.asked {
		border-left-color: var(--primary);
		background: color-mix(in oklab, var(--primary) 5%, transparent);
	}
	.suggested,
	.capabilities {
		border-left-color: var(--muted-foreground);
	}
	.stated {
		display: block;
		color: var(--muted-foreground);
	}
</style>
