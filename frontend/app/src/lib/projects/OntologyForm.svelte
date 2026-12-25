<script lang="ts">
	// The edit form of a project's classes, mounted each time its dialog opens. What the reader changed is kept apart from
	// the definition as it stands, which is read again while the form is open: a field they left alone follows it, and a
	// save sends the definition as it stands with their changes in it, so what the form does not show (a class's colour,
	// whether its regions carry text, whether a blank item is accepted) is kept.
	import { Button } from '@ui-kit/core/button';
	import { Checkbox } from '@ui-kit/core/checkbox';
	import { Input } from '@ui-kit/core/input';
	import { shapeTypeLabel } from '@workbench/labeling/shape-types';
	import { Select } from '@ui-kit/core/select';

	import { updateProjectOntology } from '#lib/api/projects.api.ts';
	import type { Project } from '#lib/api/projects.types.ts';
	import ClassMeaning from './ClassMeaning.svelte';
	import { edited } from './edits.ts';
	import type { NamedItem } from '#lib/item-link.ts';

	let {
		projectId,
		ontology,
		oncancel,
		onsaved,
	}: {
		projectId: string;
		ontology: Project['ontology'];
		oncancel: () => void;
		onsaved: () => void;
	} = $props();

	const uid = $props.id();

	const TASK_KINDS = [
		'object-detection',
		'image-segmentation',
		'image-classification',
		'token-classification',
		'image-to-text',
		'document-question-answering',
		'reading-order',
	];
	const SHAPE_KINDS = ['bbox', 'polygon', 'mask', 'segment', 'tag', 'text'];
	const shapesSaid = (shapes: string): string =>
		shapes === '' ? 'Any shape' : shapes.split(' ').map(shapeTypeLabel).join(' or ');

	/** What this form edits of the definition as it stands, as its fields hold it. The shapes are every class's (the form
	 *  refuses classes that differ in them), none meaning any. */
	const stored = $derived({
		classes: ontology.classes.map((c) => c.name).join(', '),
		shapes: ontology.classes[0]?.tools.join(' ') ?? 'bbox',
		task: ontology.kind || 'free',
		required: ontology.classes.length > 0 && ontology.classes.every((c) => c.required),
	});
	let edits = $state.raw<Partial<typeof stored>>({});
	const form = $derived({ ...stored, ...edits });
	function edit(change: Partial<typeof stored>): void {
		edits = edited(stored, edits, change);
		over = edits.classes === undefined ? null : (over ?? stored.classes);
	}
	/** What the reader wrote of a class, by its name: what it means, and the item that shows it. */
	let said = $state.raw<Record<string, { meaning?: string; example?: NamedItem | null }>>({});
	const say = (name: string, change: { meaning?: string; example?: NamedItem | null }): void => {
		said = { ...said, [name]: { ...said[name], ...change } };
	};
	/** The classes as they stood when the reader first changed them. */
	let over = $state<string | null>(null);
	let saving = $state(false);
	let error = $state('');
	/** Someone else changed the classes since the reader did: a save replaces the list whole, so the reader is told whose
	 *  they replace. The project read again after the reader's own save says nothing. */
	const replaces = $derived(!saving && edits.classes !== undefined && over !== stored.classes);

	/** What this form cannot express, so it can refuse rather than flatten it.
	 *
	 *  Deliberately the same three fields the create dialog offers and no more. A per-class tool
	 *  editor and a relation editor are real pieces of work with their own UI questions; a half one
	 *  here would let a manager silently drop structure they never saw. */
	const wouldLose = $derived.by(() => {
		const lost: string[] = [];
		if (ontology.relations.length > 0) lost.push('relations between labels');
		if (ontology.classes.some((c) => c.attributes.length > 0)) lost.push('attributes');
		if (new Set(ontology.classes.map((c) => c.tools.join('/'))).size > 1) {
			lost.push('shapes that differ from class to class');
		}
		return lost;
	});

	/** The classes as a save sends them: one the definition holds keeps all of it that the reader did not change. */
	const classes = $derived.by(() => {
		const held = new Map(ontology.classes.map((c) => [c.name, c]));
		// A definition this form cannot show whole keeps every class as it is but for what is said of it.
		if (wouldLose.length > 0) return ontology.classes.map((c) => ({ ...c, ...said[c.name] }));
		const names = form.classes
			.split(',')
			.map((c) => c.trim())
			.filter(Boolean);
		return [...new Set(names)].map((name) => ({
			required: form.required,
			...held.get(name),
			name,
			...said[name],
			tools: form.shapes === '' ? [] : form.shapes.split(' '),
			...(edits.required === undefined ? {} : { required: edits.required }),
		}));
	});

	async function save(): Promise<void> {
		if (saving) return;
		saving = true;
		error = '';
		const result = await updateProjectOntology({
			projectId,
			ontology: { ...ontology, kind: form.task === 'free' ? '' : form.task, classes },
		});
		if (!result.ok) {
			saving = false;
			// The SERVER's own words — a 409 past `labeling`, a 403, or the model's cross-check naming
			// an undeclared class. Each is actionable, and none of them is "save failed".
			error = result.detail;
			return;
		}
		onsaved();
	}
</script>

{#snippet meanings()}
	{#if classes.length > 0}
		<div class="flex flex-col gap-2" role="group" aria-labelledby="{uid}-meanings">
			<p id="{uid}-meanings" class="text-sm">
				What each class means
				<span class="text-muted-foreground">(read where the class is picked)</span>
			</p>
			<ul class="flex max-h-72 flex-col gap-2 overflow-y-auto">
				{#each classes as c (c.name)}
					<li class="flex flex-col gap-1">
						<span class="text-muted-foreground text-xs break-words">{c.name}</span>
						<ClassMeaning
							name={c.name}
							bind:meaning={() => c.meaning ?? '', (meaning) => say(c.name, { meaning })}
							bind:example={() => c.example ?? null, (example) => say(c.name, { example })}
						/>
					</li>
				{/each}
			</ul>
		</div>
	{/if}
{/snippet}

{#snippet ends()}
	{#if error}
		<p class="text-destructive text-sm break-words" role="alert" data-testid="ontology-error">
			{error}
		</p>
	{/if}
	<div class="flex justify-end gap-2">
		<Button variant="ghost" onclick={oncancel}>Cancel</Button>
		<Button type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save'}</Button>
	</div>
{/snippet}

<form
	class="flex flex-col gap-3"
	onsubmit={(e) => {
		e.preventDefault();
		void save();
	}}
>
	{#if wouldLose.length > 0}
		<p class="text-sm" data-testid="ontology-too-rich">
			These labels have {new Intl.ListFormat('en').format(wouldLose)}, which this form cannot edit:
			they are changed through the annotator’s API. What each class means can be said here.
		</p>
		{@render meanings()}
	{:else}
		<label class="flex flex-col gap-1 text-sm">
			<span>Label classes <span class="text-muted-foreground">(comma-separated)</span></span>
			<Input
				bind:value={() => form.classes, (classes) => edit({ classes })}
				placeholder="e.g. person, ship, signature"
			/>
		</label>
		<label class="flex flex-col gap-1 text-sm">
			<span>Marked as</span>
			<Select
				bind:value={() => form.shapes, (shapes) => edit({ shapes })}
				ariaLabel="Marked as"
				options={[...new Set([stored.shapes, '', ...SHAPE_KINDS])].map((shapes) => ({
					value: shapes,
					label: shapesSaid(shapes),
				}))}
			/>
		</label>
		<label class="flex flex-col gap-1 text-sm">
			<span>Task type</span>
			<Select
				bind:value={() => form.task, (task) => edit({ task })}
				ariaLabel="Task type"
				options={[
					{ value: 'free', label: 'Free (no task type)' },
					...TASK_KINDS.map((kind) => ({ value: kind, label: kind })),
				]}
			/>
		</label>
		<label class="flex items-center gap-2 text-sm">
			<Checkbox
				bind:checked={() => form.required, (required) => edit({ required })}
				aria-label="Every class is required"
			/>
			<span>Every class is required</span>
		</label>
		{@render meanings()}
		<!-- Said out loud, because it is the property that makes editing safe at all: an item someone has
		     started keeps the copy it was issued under, so their work is judged by the contract they
		     worked to. Without that, an edit mid-flight would retroactively invalidate someone's work. -->
		<p class="text-muted-foreground text-xs">
			Items nobody has started yet take this definition too. An item someone has claimed or worked
			on keeps the definition it was issued under.
		</p>
		{#if replaces}
			<p class="text-warning-ink text-sm" role="status">
				Someone changed the classes while this was open.
				{ontology.classes.length > 0
					? `They are now ${ontology.classes.map((c) => c.name).join(', ')}.`
					: 'There are none now.'} Saving replaces them with yours.
			</p>
		{/if}
	{/if}
	{@render ends()}
</form>
