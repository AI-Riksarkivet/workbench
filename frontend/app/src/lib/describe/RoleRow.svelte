<script lang="ts">
	/**
	 * One role of the description: what it is and what it names. Read, it is a line; being edited, a press opens it, and
	 * opened it says where its answer comes from and offers what it could name, the same columns the tables offer beside it.
	 * A dashed answer is the workbench's suggestion, confirmed with one press or left to be saved as it stands.
	 */
	import { Check, ChevronDown, ChevronRight } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { Checkbox } from '@ui-kit/core/checkbox';
	import { Input } from '@ui-kit/core/input';
	import { RadioGroup } from '@ui-kit/core/radio-group';
	import { Select } from '@ui-kit/core/select';
	import type { AnswerValue } from '#lib/api/descriptors.api.ts';
	import {
		LEAVE_OUT,
		columnsAnswer,
		labelAnswer,
		optionAnswer,
		type Field,
		type Place,
	} from './form.ts';
	import type { Faults } from '@workbench/explorer-api/descriptor';
	import GraphEditor from './GraphEditor.svelte';
	import { graphText, type FormTable } from './graph-form.ts';
	import { purposeOf } from './roles.ts';

	let {
		field,
		tables,
		editing,
		open,
		missing,
		fault,
		dropped,
		refusal,
		onopen,
		onpoint,
		onanswer,
		onconfirm,
	}: {
		field: Field;
		/** The dataset's tables the reader may name, with their columns. */
		tables: readonly FormTable[];
		editing: boolean;
		open: boolean;
		/** It is asked, and unanswered. */
		missing: boolean;
		/** What is wrong with the tables in what it names, which leaves it, or that part of it, out. */
		fault: Faults[string] | null;
		/** What it was answered that the tables offer no more. */
		dropped: readonly string[];
		/** Why the last save refused its answer. */
		refusal: string | null;
		onopen: (open: boolean) => void;
		onpoint: (places: readonly Place[] | null) => void;
		onanswer: (value: AnswerValue) => void;
		onconfirm: () => void;
	} = $props();

	/** A choice of more options than this is a list to pick from rather than buttons. */
	const RADIO_MAX = 6;

	const id = $props.id();
	const purpose = $derived(purposeOf(field.path));
	const settable = $derived(editing && field.kind !== 'fact');
	const said = $derived.by((): string => {
		// Why it holds nothing is said under it.
		if (fault !== null && field.state === 'absent') return '';
		switch (field.kind) {
			case 'fact':
				return field.text;
			case 'model':
				return field.value.trim();
			case 'graph':
				return field.value === null ? '' : graphText(field.value);
			case 'many':
				return field.value.join(', ');
			case 'one':
				return field.value === null || field.value === LEAVE_OUT
					? ''
					: (field.options.find((option) => option.value === field.value)?.label ?? '');
		}
	});
	/** What it names in parts, those the tables do not hold marked. */
	const parts = $derived.by((): { text: string; lost: boolean }[] => {
		if (fault === null) return [{ text: said, lost: false }];
		if (fault.columns.length === 0) return [{ text: said, lost: true }];
		const names = field.places.flatMap(({ column }) => (column === null ? [] : [column]));
		return said === names.join(', ')
			? names.map((text) => ({ text, lost: fault.columns.includes(text) }))
			: [{ text: said, lost: true }];
	});
	const empty = $derived(
		missing
			? 'Choose'
			: editing && field.kind === 'one' && field.value === null
				? 'Not chosen'
				: 'None',
	);

	function onkeydown(event: KeyboardEvent): void {
		if (event.key !== 'Escape' || !open) return;
		event.stopPropagation();
		// The panel may stand in a window of its own.
		const head = (event.currentTarget as HTMLElement).ownerDocument.getElementById(`${id}-head`);
		onopen(false);
		head?.focus();
	}
</script>

{#snippet line()}
	<span
		class="text-muted-foreground w-28 shrink-0 text-left [overflow-wrap:anywhere] @max-[44rem]:w-24"
		>{field.title}</span
	>
	<span
		class={[
			'min-w-0 flex-1 text-left [overflow-wrap:anywhere]',
			said === '' ? (missing ? 'text-primary' : 'text-muted-foreground') : 'text-foreground',
		]}
	>
		<span
			class={[
				said !== '' && field.kind !== 'model' && field.kind !== 'graph' && 'font-mono text-xs',
				field.pending && 'border-muted-foreground border-b border-dashed',
			]}
			>{#if said === ''}{empty}{:else}{#each parts as part, i (i)}{i > 0 ? ', ' : ''}<span
						class={[part.lost && 'line-through']}
						data-lost={part.lost || undefined}>{part.text}</span
					>{/each}{/if}</span
		>{#if field.pending}<span class="sr-only">, suggested</span>{/if}
		{#if fault !== null}
			<span class="text-muted-foreground block">{fault.text}</span>
		{:else if dropped.length > 0}
			<span class="text-muted-foreground block"
				><span class="font-mono text-xs">{dropped.join(', ')}</span>
				{dropped.length === 1 ? 'does' : 'do'} not fit</span
			>
		{/if}
	</span>
{/snippet}

<li
	data-role={field.path}
	data-missing={missing || undefined}
	data-suggested={field.pending || undefined}
	class={['text-xs', open && 'bg-muted/50']}
	onpointerenter={() => onpoint(field.places)}
	onpointerleave={() => onpoint(null)}
	onfocusin={() => onpoint(field.places)}
	onfocusout={() => onpoint(null)}
>
	{#if settable}
		<div class="flex items-start">
			<button
				type="button"
				id="{id}-head"
				class="hover:bg-accent focus-visible:ring-ring flex min-w-0 flex-1 items-start gap-2 py-1.5 pr-2 pl-2 outline-none focus-visible:ring-2 focus-visible:ring-inset"
				aria-expanded={open}
				aria-controls="{id}-body"
				onclick={() => onopen(!open)}
				{onkeydown}
			>
				{#if open}<ChevronDown class="text-muted-foreground mt-0.5 size-3 shrink-0" />{:else}<ChevronRight
						class="text-muted-foreground mt-0.5 size-3 shrink-0"
					/>{/if}
				{@render line()}
			</button>
			{#if field.pending}
				<Button
					variant="ghost"
					size="icon-xs"
					class="mt-0.5 mr-1"
					aria-label="Confirm {field.title}"
					title="Confirm the suggestion"
					onclick={onconfirm}><Check /></Button
				>
			{/if}
		</div>
	{:else}
		<div class={['flex items-start gap-2 py-1.5 pr-3', editing ? 'pl-7' : 'pl-3']}>
			{@render line()}
		</div>
	{/if}

	{#if settable && open}
		<!-- svelte-ignore a11y_no_noninteractive_element_interactions (Escape in any control of it closes it) -->
		<div
			id="{id}-body"
			role="group"
			aria-label={field.title}
			class="flex flex-col gap-2 pr-3 pb-3 pl-7"
			{@attach (body: HTMLElement) => body.scrollIntoView({ block: 'nearest' })}
			{onkeydown}
		>
			<div class="text-muted-foreground flex flex-col gap-1 leading-relaxed">
				{#if purpose}<p class="text-foreground">{purpose}</p>{/if}
				{#if field.reason}<p>{field.reason}</p>{/if}
			</div>
			{#if field.kind === 'one'}
				{#if field.options.length > RADIO_MAX}
					<Select
						bind:value={() => field.value ?? '', (value) => onanswer(optionAnswer(field, value))}
						options={field.options}
						ariaLabel={field.title}
						placeholder="Choose one"
					/>
				{:else if field.options.length > 0}
					<RadioGroup
						class="-ml-1.5 gap-0"
						bind:value={() => field.value ?? '', (value) => onanswer(optionAnswer(field, value))}
						options={field.options}
					/>
				{/if}
				{#if field.unavailable.length > 0}
					<ul class="text-muted-foreground flex flex-col gap-1" aria-label="Not available to you">
						{#each field.unavailable as option (option.label)}
							<li data-unavailable>
								<span class="font-mono line-through">{option.label}</span>
								{option.reason}
							</li>
						{/each}
					</ul>
				{/if}
			{:else if field.kind === 'many'}
				{#if field.options.length === 0}
					<p class="text-muted-foreground">No column of this table fits.</p>
				{/if}
				<div class="flex flex-col gap-1.5">
					{#each field.options as option (option.value)}
						{@const on = field.value.includes(option.value)}
						<div class="flex min-h-6 items-center gap-2">
							<label class="flex min-w-0 flex-1 items-center gap-2">
								<Checkbox
									checked={on}
									onCheckedChange={(next) =>
										onanswer(
											columnsAnswer(
												field,
												next
													? [...field.value, option.value]
													: field.value.filter((column) => column !== option.value),
											),
										)}
								/>
								<span class="truncate font-mono text-xs" title={option.label}>{option.label}</span>
							</label>
							{#if field.labels && on}
								<div class="w-32 shrink-0">
									<Input
										size="xs"
										value={field.labels[option.value] ?? ''}
										oninput={(event: Event) =>
											onanswer(
												labelAnswer(
													field,
													option.value,
													(event.currentTarget as HTMLInputElement).value,
												),
											)}
										aria-label="Label shown for {option.value}"
										maxlength={128}
									/>
								</div>
							{/if}
						</div>
					{/each}
				</div>
			{:else if field.kind === 'graph'}
				<GraphEditor graph={field.value} offered={field.options} {tables} {onanswer} />
			{:else if field.kind === 'model'}
				{#if field.note}<p id="{id}-note" data-testid="model-note">{field.note}</p>{/if}
				<Input
					size="sm"
					class="md:text-xs"
					value={field.value}
					oninput={(event: Event) => onanswer((event.currentTarget as HTMLInputElement).value)}
					placeholder="The model’s name and version"
					maxlength={256}
					aria-label={field.title}
					aria-invalid={refusal !== null}
					aria-describedby={field.note ? `${id}-note` : undefined}
				/>
			{/if}
		</div>
	{/if}
	{#if refusal}
		<p class="text-destructive px-3 pb-2 leading-relaxed" role="alert">{refusal}</p>
	{/if}
</li>
