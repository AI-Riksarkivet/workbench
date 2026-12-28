<script lang="ts">
	// The edit form of a project's classes, mounted each time its dialog opens. What the reader changed is kept apart from
	// the definition as it stands, which is read again while the form is open: a field they left alone follows it, and a
	// save sends the definition as it stands with their changes in it, so what the form does not show (a class's colour,
	// whether its regions carry text, whether a blank item is accepted) is kept.
	import { tick } from 'svelte';
	import { Button } from '@ui-kit/core/button';
	import { Checkbox } from '@ui-kit/core/checkbox';
	import { Input } from '@ui-kit/core/input';
	import { shapeTypeLabel } from '@workbench/labeling/shape-types';
	import { Select } from '@ui-kit/core/select';

	import { toast } from '@ui-kit/core/toast';
	import { CLASS_LIST, LONGEST, SHOWN } from '#lib/field-limits.ts';
	import { updateProjectOntology } from '#lib/api/projects.api.ts';
	import type { Project } from '#lib/api/projects.types.ts';
	import ClassMeaning from './ClassMeaning.svelte';
	import { choosable, isTree, standing } from '#lib/labels/class-tree.ts';
	import ClassGroupCheck from './ClassGroupCheck.svelte';
	import ClassRowMenu from './ClassRowMenu.svelte';
	import { levelOf, outlined, parentOf, type OutlineRow } from './class-outline.ts';
	import { edited } from './edits.ts';
	import { onNameTab } from './name-tab.ts';
	import type { NamedItem } from '#lib/item-link.ts';
	import { counted } from '#lib/words.ts';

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

	/** The classes a label may carry, with what each takes from the ones above it. */
	const offered = $derived(choosable(standing(ontology.classes)));
	/** What this form edits of the definition as it stands, as its fields hold it. The shapes are every class's (the form
	 *  refuses classes that differ in them), none meaning any. */
	const stored = $derived({
		classes: ontology.classes.map((c) => c.name).join(', '),
		shapes: offered[0]?.tools.join(' ') ?? 'bbox',
		task: ontology.kind || 'free',
		required: ontology.classes.length > 0 && ontology.classes.every((c) => c.required),
	});
	let edits = $state.raw<Partial<typeof stored>>({});
	const form = $derived({ ...stored, ...edits });
	function edit(change: Partial<typeof stored>): void {
		edits = edited(stored, edits, change);
		if (arranged === null) over = edits.classes === undefined ? null : (over ?? standsAs);
	}

	/** One class in the list: by the name it is held under, or a new one's own key, whatever it is called here. */
	interface Row extends OutlineRow {
		readonly key: string;
		readonly name: string;
	}
	/** The classes as the reader arranged them, once they did: they are then named in their rows, and no more in one line,
	 *  which cannot say what stands under what. */
	let arranged = $state.raw<readonly Row[] | null>(null);
	const tree = $derived(arranged !== null || isTree(ontology.classes));
	const rows = $derived.by((): readonly Row[] => {
		if (arranged !== null) return arranged;
		if (tree || wouldLose.length > 0)
			return outlined(ontology.classes).map(({ name, level, group }) => ({
				key: name,
				name,
				...(level ? { level } : {}),
				...(group ? { group } : {}),
			}));
		const names = form.classes
			.split(',')
			.map((c) => c.trim())
			.filter(Boolean);
		return [...new Set(names)].map((name) => ({ key: name, name }));
	});
	function arrange(next: readonly Row[]): void {
		over ??= standsAs;
		arranged = next;
	}
	let list = $state<HTMLUListElement | null>(null);
	let made = 0;
	async function add(): Promise<void> {
		made += 1;
		// No class's name: the annotator refuses one that begins with a space.
		arrange([...rows, { key: ` ${made}`, name: '' }]);
		await tick();
		[...(list?.querySelectorAll<HTMLInputElement>('input[data-class-name]') ?? [])].at(-1)?.focus();
	}

	/** What the reader wrote of a class, by its row's key: what it means, and the item that shows it. */
	let said = $state.raw<Record<string, { meaning?: string; example?: NamedItem | null }>>({});
	const say = (key: string, change: { meaning?: string; example?: NamedItem | null }): void => {
		said = { ...said, [key]: { ...said[key], ...change } };
	};
	/** The classes as they stand: each name, and the class it stands under. */
	const standsAs = $derived(
		JSON.stringify(ontology.classes.map((c) => [c.name, c.parent ?? '', c.group])),
	);
	/** The classes as they stood when the reader first changed them. */
	let over = $state<string | null>(null);
	let saving = $state(false);
	let error = $state('');
	/** Someone else changed the classes since the reader did: a save replaces the list whole, so the reader is told whose
	 *  they replace. The project read again after the reader's own save says nothing. */
	const replaces = $derived(
		!saving && (arranged !== null || edits.classes !== undefined) && over !== standsAs,
	);

	/** What this form cannot express, so it can refuse rather than flatten it.
	 *
	 *  Deliberately the same three fields the create dialog offers and no more. A per-class tool
	 *  editor and a relation editor are real pieces of work with their own UI questions; a half one
	 *  here would let a manager silently drop structure they never saw. */
	const wouldLose = $derived.by(() => {
		const lost: string[] = [];
		if (ontology.relations.length > 0) lost.push('relations between labels');
		if (ontology.classes.some((c) => c.attributes.length > 0)) lost.push('attributes');
		if (new Set(offered.map((c) => c.tools.join('/'))).size > 1) {
			lost.push('shapes that differ from class to class');
		}
		return lost;
	});

	/** The classes as a save sends them: one the definition holds keeps all of it that the reader did not change. */
	const classes = $derived.by(() => {
		const held = new Map(ontology.classes.map((c) => [c.name, c]));
		return rows.map(({ key, name, group = false }, i) => {
			const parent = rows[parentOf(rows, i)]?.name.trim() ?? null;
			const place = tree ? { parent, group } : {};
			// A definition this form cannot show whole keeps every class as it is but for where it stands and what is said of
			// it.
			if (wouldLose.length > 0) return { ...held.get(key)!, ...place, ...said[key] };
			return {
				required: form.required,
				...held.get(key),
				name: name.trim(),
				...place,
				...said[key],
				// What marks a class marks the ones under it.
				tools: form.shapes === '' || parent !== null ? [] : form.shapes.split(' '),
				...(edits.required === undefined ? {} : { required: edits.required }),
			};
		});
	});
	/** What each class means where it says nothing itself. */
	const whole = $derived(
		standing(
			classes.map((c, i) => ({
				name: String(i),
				parent: parentOf(rows, i) < 0 ? null : String(parentOf(rows, i)),
				meaning: c.meaning ?? '',
			})),
		),
	);
	const inherited = (i: number): string => {
		const { meaning, meaningOf } = whole[i]!;
		return meaningOf === null ? '' : `${rows[Number(meaningOf)]?.name.trim()}: ${meaning}`;
	};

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
		const lost = result.data.suggestions_unlabelled;
		if (lost > 0)
			toast.success(
				`The labels are saved. ${counted(lost, 'suggestion')} lost a label the project no longer has.`,
			);
		onsaved();
	}
</script>

{#snippet meanings()}
	{#if rows.length > 0 || tree}
		<div class="flex flex-col gap-2" role="group" aria-labelledby="{uid}-meanings">
			<p id="{uid}-meanings" class="text-sm">
				What each class means
				<span class="text-muted-foreground">(read where the class is picked)</span>
			</p>
			<ul
				bind:this={list}
				class={[
					'flex flex-col gap-2 overflow-y-auto',
					tree ? 'max-h-[min(20rem,calc(100dvh-31rem))]' : 'max-h-72',
				]}
				data-class-rows
			>
				{#each rows as row, i (row.key)}
					{@const level = levelOf(row)}
					<li
						class="flex flex-col gap-1"
						style:padding-left={level > 0 ? `${level * 1.25}rem` : undefined}
						data-testid="class-row"
					>
						<div class="flex min-h-6 items-center gap-2">
							{#if tree && wouldLose.length === 0}
								<Input
									size="sm"
									class="w-56"
									value={row.name}
									required
									maxlength={LONGEST.className}
									{...SHOWN}
									aria-label="Name of class {i + 1}"
									placeholder="Name"
									data-class-name
									oninput={(e) => {
										const name = e.currentTarget.value;
										arrange(rows.map((one) => (one.key === row.key ? { ...one, name } : one)));
									}}
									onkeydown={(e) => onNameTab(e, rows, i, arrange)}
								/>
							{:else}
								<span class="text-muted-foreground min-w-0 text-xs break-words">{row.name}</span>
							{/if}
							<ClassGroupCheck {rows} {i} onchange={arrange} />
							<span class="flex-1"></span>
							<ClassRowMenu
								{rows}
								{i}
								removable={tree && wouldLose.length === 0}
								onchange={arrange}
							/>
						</div>
						<ClassMeaning
							name={row.name}
							inherited={inherited(i)}
							bind:meaning={() => classes[i]?.meaning ?? '', (meaning) => say(row.key, { meaning })}
							bind:example={
								() => classes[i]?.example ?? null, (example) => say(row.key, { example })
							}
						/>
					</li>
				{/each}
			</ul>
			{#if tree && wouldLose.length === 0}
				<div>
					<Button variant="secondary" size="xs" data-class-add onclick={() => void add()}
						>Add a class</Button
					>
				</div>
			{/if}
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
			they are changed through the annotator’s API. What each class means, and which it stands
			under, can be changed here.
		</p>
		{@render meanings()}
	{:else}
		{#if !tree}
			<label class="flex flex-col gap-1 text-sm">
				<span>Label classes <span class="text-muted-foreground">(comma-separated)</span></span>
				<Input
					bind:value={() => form.classes, (classes) => edit({ classes })}
					placeholder="e.g. person, ship, signature"
					{...CLASS_LIST}
				/>
			</label>
		{/if}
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
