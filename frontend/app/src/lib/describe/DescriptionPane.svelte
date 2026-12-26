<script lang="ts">
	/**
	 * A dataset's description beside its tables: who gave it, and each role with what it names, in the order a person
	 * thinks of them (what the documents are, which rows are the items, what else the tables hold). Read, it is a list;
	 * being edited, each role opens on what it could name, the ones still to be answered are named at the foot and lead
	 * there, and one Save or Cancel ends it.
	 *
	 * A person's description stands over the pipeline's stamp (ADR 0048), so it says where the two differ, whether the
	 * pipeline has stamped anew since, and offers the pipeline's again. The save is the annotator's to judge all the
	 * same: a refused answer is said on its role, a save that lost a race with another (409) reads the record and the
	 * suggestion again, and the answers stay as the person left them.
	 */
	import { X } from '@lucide/svelte';
	import * as AlertDialog from '@ui-kit/core/alert-dialog';
	import { Button, buttonVariants } from '@ui-kit/core/button';
	import type { DatasetSchema } from '#lib/api/datasets.api.ts';
	import {
		clearDescriptor,
		descriptorStanding,
		descriptorSuggestion,
		setDescriptor,
		type AnswerValue,
		type Standing,
		type Suggestion,
	} from '#lib/api/descriptors.api.ts';
	import { formatMoment } from '#lib/dates.ts';
	import { failureText } from '#lib/failure.ts';
	import { asSentence } from '#lib/words.ts';
	import Subject from '#lib/identity/Subject.svelte';
	import { describing } from './describe.svelte.ts';
	import {
		answer,
		confirmed,
		describedForm,
		requestBody,
		stillLost,
		type DescribeForm,
		type Field,
		type Place,
	} from './form.ts';
	import RoleRow from './RoleRow.svelte';
	import { grouped, roleNames } from './roles.ts';

	let {
		dataset,
		description,
		tables,
		suggestion,
		standing,
		form,
		failure,
		act,
		onpoint,
		onrole,
	}: {
		dataset: string;
		description: DatasetSchema['description'];
		/** The dataset's tables, whose columns a graph is stated by. */
		tables: DatasetSchema['tables'];
		suggestion: Suggestion | null;
		standing: Standing | null;
		form: DescribeForm | null;
		/** Why the roles could not be read. */
		failure: unknown;
		/** What editing it is called here: "Describe", "Edit description". */
		act: string;
		onpoint: (places: readonly Place[] | null) => void;
		/** A role was opened to be answered: its columns are brought into view. */
		onrole: () => void;
	} = $props();

	const editing = $derived(describing.isEditing(dataset));
	const nameable = $derived(
		tables.filter((table) => !standing || standing.writable[table.name] === true),
	);
	const record = $derived(standing?.record ?? null);
	/** The roles left out of the description that applies, each with what is wrong, said at the role: while it is being
	 *  edited, those the answers so far still name. */
	const faults = $derived(
		editing && form && suggestion
			? stillLost(form, describedForm(suggestion, record?.answers ?? {}), description.faults)
			: description.faults,
	);
	const lost = $derived(
		Object.fromEntries(Object.keys(faults).map((path) => [path, description.left_out[path] ?? ''])),
	);
	const left = $derived(Object.keys(faults).length);
	const groups = $derived(form ? grouped(form.fields, { editing, lost }) : null);
	const lacking = $derived(new Set(form?.missing.map(({ path }) => path)));
	const suggested = $derived(form?.fields.filter((field) => field.pending).length ?? 0);
	const overrides = $derived(description.overrides);
	/** A record that names a table that is gone applies to nobody, whoever set it. */
	const dead = $derived(record?.dead ?? false);
	const onRow = $derived(
		describing.refusal?.choice != null &&
			(form?.fields.some((field) => field.path === describing.refusal?.choice) ?? false),
	);

	let pane = $state<HTMLElement | null>(null);

	function given(path: string, value: AnswerValue): void {
		describing.given = answer(describing.given ?? record?.answers ?? {}, path, value);
		if (describing.refusal?.choice === path) describing.refusal = null;
	}

	function confirm(fields: readonly Field[]): void {
		describing.given = fields.reduce(confirmed, describing.given ?? record?.answers ?? {});
	}

	function openRole(path: string | null): void {
		describing.role = path;
		if (path !== null) onrole();
	}

	/** Open the role a missing choice is answered at, and go there. */
	function lead(path: string): void {
		openRole(path);
		const row = pane?.querySelector<HTMLElement>(`[data-role="${CSS.escape(path)}"]`);
		row?.scrollIntoView({ block: 'nearest' });
		row?.querySelector<HTMLElement>('button')?.focus();
	}

	async function save(): Promise<void> {
		if (!suggestion || !form || form.missing.length > 0 || describing.saving) return;
		describing.saving = true;
		describing.refusal = null;
		const answers = describing.given ?? record?.answers ?? {};
		const result = await setDescriptor({
			dataset,
			answers: requestBody(suggestion, answers, standing?.writable ?? null).answers,
		});
		if (result.ok) await describing.changed(dataset);
		else if (result.status === 409) {
			// Another description stands in the way: one saved or cleared meanwhile, or one this reader may not see (the
			// door answers both alike). What this was built from is read again, over the person's answers, which stay.
			describing.given = answers;
			await Promise.allSettled([
				descriptorSuggestion(dataset).refresh(),
				descriptorStanding(dataset).refresh(),
			]);
			describing.refusal = {
				detail:
					'This description could not be saved: the dataset’s description changed while you were editing, or one you cannot see is in place. It has been read again and your answers are kept: check what it shows now, and save again.',
				choice: null,
			};
		} else {
			const choice = result.extensions?.choice;
			describing.refusal = {
				detail: result.detail,
				choice: typeof choice === 'string' ? choice : null,
			};
			if (typeof choice === 'string') describing.role = choice;
		}
		describing.saving = false;
	}

	/** What is asked before it is done: dropping unsaved answers, or clearing the description. */
	let asking = $state<'discard' | 'clear'>('discard');
	let askOpen = $state(false);
	let careful = $state<HTMLElement | null>(null);
	let clearing = $state(false);
	let clearRefusal = $state<string | null>(null);

	function ask(what: 'discard' | 'clear'): void {
		asking = what;
		askOpen = true;
	}

	function cancel(): void {
		if (describing.unsaved) ask('discard');
		else describing.stop();
	}

	async function agreed(): Promise<void> {
		askOpen = false;
		if (asking === 'discard') return describing.stop();
		clearing = true;
		clearRefusal = null;
		const result = await clearDescriptor({ dataset });
		if (result.ok) await describing.changed(dataset);
		else {
			clearRefusal = result.detail;
			// A 409 is a change made meanwhile: what is shown is read again.
			if (result.status === 409) void descriptorStanding(dataset).refresh();
		}
		clearing = false;
	}

	const QUESTION = $derived(
		asking === 'discard'
			? {
					title: 'Drop your changes?',
					text: 'What you answered since you started has not been saved.',
					keep: 'Keep editing',
					go: 'Drop changes',
				}
			: description.stamped
				? {
						title: 'Use the pipeline’s description again?',
						text: 'The description a person set is removed, and everyone reads the dataset by the pipeline’s stamp.',
						keep: 'Cancel',
						go: 'Use the pipeline’s',
					}
				: {
						title: 'Clear the description?',
						text: 'Everyone then sees its tables as they are, and their rows cannot be sent to a project until it is described again.',
						keep: 'Cancel',
						go: 'Clear',
					},
	);
</script>

{#snippet standingText()}
	{#if description.declared_by === 'person'}
		<p>
			Set by {#if record}<span title={description.set_by ?? undefined}>{record.set_by}</span>{:else}<Subject
					value={description.set_by}
				/>{/if}{#if description.set_at}, {formatMoment(description.set_at)}{/if}.
		</p>
	{:else if description.declared_by === 'stamp'}
		<p>Given by the pipeline that wrote the tables, in the stamp it left on them.</p>
	{:else if description.declared_by === 'file'}
		<p>Given by the deployment, which stands over any other.</p>
	{:else if dead && record}
		<p>
			The one {record.set_by} set names a table that is not there, so it applies to nobody.
		</p>
	{:else if description.problem}
		<p>It could not be used: {description.problem}.</p>
	{:else}
		<p>Nothing describes this dataset. These are the workbench’s suggestions from its tables.</p>
	{/if}
	{#if description.declared_by === 'stamp' && description.problem}
		<p class="text-foreground">
			A person’s description could not be used: {description.problem}.
		</p>
	{:else if description.declared_by === 'person' && description.problem}
		<p class="text-foreground">But {description.problem}.</p>
	{/if}
	{#if description.unchecked}
		<p class="text-foreground">
			Whether a person has described it could not be read just now, so this may not be the last
			word.
		</p>
	{/if}
	{#if overrides}
		<p data-testid="overrides">
			{#if overrides.differs.length === 0}
				It says the same as the pipeline’s stamp, which it stands over.
			{:else}
				It stands over the pipeline’s stamp, and differs in
				<span class="text-foreground">{roleNames(overrides.differs, form?.fields ?? [])}</span>.
			{/if}
		</p>
		{#if overrides.changed}
			<p class="text-foreground" data-testid="stamp-changed">
				The pipeline has stamped a new description since this one was set.
			</p>
		{/if}
	{/if}
{/snippet}

<section
	bind:this={pane}
	aria-label={editing ? 'Edit the description' : 'Description'}
	class="bg-card border-border flex h-full w-80 shrink-0 flex-col border-l @max-[44rem]:w-64 @max-[36rem]:w-full @max-[36rem]:border-l-0"
	data-testid="description-pane"
>
	<header class="flex flex-col gap-1.5 px-3 py-2.5 text-xs">
		<div class="flex h-6 items-center gap-2">
			<h3 class="text-foreground flex-1 text-sm">
				{editing ? act : 'Description'}
			</h3>
			{#if !editing}
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label="Close the description"
					onclick={() => describing.show(dataset, false)}><X /></Button
				>
			{/if}
		</div>
		<div class="text-muted-foreground flex flex-col gap-1.5 leading-relaxed">
			{#if editing}
				<p>
					Choose a role to see the columns that could play it, or press a column to say what it is.
				</p>
				{#if description.stamped}
					<p>Yours is used in place of the pipeline’s, which stays and can be used again.</p>
				{/if}
			{:else}
				{@render standingText()}
				{#if standing && !standing.may_set}
					<p class="text-foreground">
						<span data-testid="describe-refusal">{asSentence(standing.refusal ?? '')}</span>
					</p>
				{/if}
				{#if standing && record && (standing.may_set || standing.may_clear)}
					<Button
						variant="secondary"
						size="xs"
						class="self-start"
						disabled={clearing}
						onclick={() => ask('clear')}
						>{clearing
							? 'Clearing…'
							: description.stamped
								? 'Use the pipeline’s again'
								: 'Clear'}</Button
					>
				{/if}
				{#if clearRefusal}<p class="text-destructive" role="alert">{clearRefusal}</p>{/if}
			{/if}
		</div>
	</header>

	<div class="cut-lines min-h-0 flex-1 overflow-y-auto">
		{#if failure && !form}
			<p class="text-destructive p-3 text-xs" role="alert">
				What the tables tell could not be read: {failureText(failure)}
			</p>
		{:else if !groups || !form}
			<p class="text-muted-foreground p-3 text-xs" role="status">Reading the tables…</p>
		{:else}
			{#if editing && form.blocked}
				<p class="p-3 text-xs" role="alert" data-testid="describe-blocked">{form.blocked}</p>
			{/if}
			{#each groups.groups as group (group.name)}
				<h4 class="bg-card text-muted-foreground sticky top-0 z-10 px-3 pt-2.5 pb-1 text-xs">
					{group.name}
				</h4>
				<ul aria-label={group.name}>
					{#each group.fields as field (field.path)}
						<RoleRow
							{field}
							tables={nameable}
							{editing}
							open={editing && describing.role === field.path}
							missing={editing && lacking.has(field.path)}
							fault={faults[field.path] ?? null}
							dropped={form.dropped[field.path] ?? []}
							refusal={describing.refusal?.choice === field.path ? describing.refusal.detail : null}
							onopen={(open) => openRole(open ? field.path : null)}
							{onpoint}
							onanswer={(value) => given(field.path, value)}
							onconfirm={() => confirm([field])}
						/>
					{/each}
					{#each group.lost as why (why)}
						<li class="text-muted-foreground px-3 py-1.5 text-xs">{why}</li>
					{/each}
				</ul>
			{/each}
			{#if groups.absent.length > 0}
				<p class="text-muted-foreground p-3 text-xs leading-relaxed">
					Nothing in the tables fits: {groups.absent.map((field) => field.title).join(', ')}.
				</p>
			{/if}
		{/if}
	</div>

	{#if editing}
		<footer class="flex flex-col gap-2 px-3 py-2.5 text-xs">
			{#if describing.refusal && !onRow}
				<p class="text-destructive leading-relaxed" role="alert" data-testid="describe-refused">
					{describing.refusal.detail}
				</p>
			{/if}
			{#if form && form.missing.length > 0}
				<div id="describe-remaining" aria-live="polite">
					<p class="text-foreground">
						{form.missing.length === 1 ? 'One answer' : `${form.missing.length} answers`} left before
						it can be saved
					</p>
					<ul class="mt-1 flex flex-col items-start">
						<!-- By place: a graph may lack several parts, all answered at its one role. -->
						{#each form.missing as { path, title }, i (i)}
							<li>
								<button
									type="button"
									class="text-primary focus-visible:ring-ring py-0.5 text-left outline-none hover:underline focus-visible:ring-2"
									onclick={() => lead(path)}>{title}</button
								>
							</li>
						{/each}
					</ul>
				</div>
			{:else if form}
				<div class="text-muted-foreground flex items-center gap-2" id="describe-remaining">
					<p class="flex-1" aria-live="polite">
						{suggested === 0
							? 'Everything needed is answered.'
							: `${suggested === 1 ? 'One suggestion is' : `${suggested} suggestions are`} saved as ${suggested === 1 ? 'it stands' : 'they stand'}.`}
					</p>
					{#if suggested > 0}
						<Button
							variant="ghost"
							size="xs"
							onclick={() => confirm(form.fields.filter((f) => f.pending))}>Confirm all</Button
						>
					{/if}
				</div>
			{/if}
			{#if left > 0}
				<p class="text-muted-foreground" data-testid="still-left-out">
					{left === 1 ? 'One part is' : `${left} parts are`} still left out.
				</p>
			{/if}
			<div class="flex justify-end gap-2">
				<Button variant="ghost" size="xs" onclick={cancel} disabled={describing.saving}
					>Cancel</Button
				>
				<Button
					size="xs"
					onclick={() => void save()}
					disabled={describing.saving || !form || form.missing.length > 0}
					aria-describedby="describe-remaining"
					>{describing.saving ? 'Saving…' : 'Save description'}</Button
				>
			</div>
		</footer>
	{/if}
</section>

<AlertDialog.Root bind:open={askOpen}>
	<AlertDialog.Content
		onOpenAutoFocus={(event) => {
			// The careful answer is the one the focus starts on.
			event.preventDefault();
			careful?.focus();
		}}
	>
		<AlertDialog.Title>{QUESTION.title}</AlertDialog.Title>
		<AlertDialog.Description>{QUESTION.text}</AlertDialog.Description>
		<div class="flex justify-end gap-2">
			<AlertDialog.Cancel bind:ref={careful}>{QUESTION.keep}</AlertDialog.Cancel>
			<AlertDialog.Action
				class={buttonVariants({ variant: 'destructive' })}
				onclick={() => void agreed()}>{QUESTION.go}</AlertDialog.Action
			>
		</div>
	</AlertDialog.Content>
</AlertDialog.Root>
