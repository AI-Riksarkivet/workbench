<script lang="ts">
	/**
	 * The set-up of one view of a table nobody stamped: which columns place the Atlas's points, link the
	 * Graph's nodes or nest the Tree's rows. The form opens with what the table's profile suggests
	 * (`./suggest.ts`): a role is filled in only where exactly one candidate is offered, and every candidate
	 * shows why it is offered. Nothing is drawn until the person confirms; nothing is written to the table.
	 *
	 * The Graph and the Tree show what the picked columns hold in the profile's sample of the table before
	 * they are drawn (distinct nodes, unmatched references, self-loops, empty rows, values that are no
	 * finite number, mixed kinds of key, orphans and cycles), asked of the viewer's check doors once the
	 * person has stopped changing the columns for a moment (`CHECK_AFTER_MS`), never of the whole view: a
	 * form being edited starts one small read, not a build per keystroke. It warns; it does not block.
	 */
	import {
		ArrowRightLeft,
		Check,
		CornerDownRight,
		FolderTree,
		GitFork,
		Move,
		Sparkles,
		TriangleAlert,
		Waypoints,
	} from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { Input } from '@ui-kit/core/input';
	import { Skeleton } from '@ui-kit/core/skeleton';
	import ColumnPicker, { type ColumnOption } from './ColumnPicker.svelte';
	import { graphCheck, treeCheck, type TableProfile } from '#lib/api/derived.api.ts';
	import { failureText } from '#lib/failure.ts';
	import { prefillAtlas, prefillGraph, prefillTree, suggest, type Candidate } from './suggest.ts';
	import type { AtlasSetup, GraphSetup, TreeSetup } from '#lib/api/setups.ts';
	import type { SetupPanel } from './setup.ts';
	import { writtenVersion } from '#lib/api/reading.ts';

	type AnySetup = AtlasSetup | GraphSetup | TreeSetup;

	let {
		panel,
		dataset,
		profile,
		current,
		onconfirm,
		oncancel,
	}: {
		panel: SetupPanel;
		dataset: string;
		profile: TableProfile;
		/** The set-up in force, which the form edits; none opens it on the suggestions. */
		current: AnySetup | undefined;
		onconfirm: (setup: AnySetup) => void;
		/** Shown where a set-up is in force, to keep it. */
		oncancel?: (() => void) | undefined;
	} = $props();

	const id = $props.id();
	const suggestions = $derived(suggest(profile));

	/** The form's fields, every one a column name or '' for none; the shapes pick which fields apply. */
	interface Draft {
		place: 'columns' | 'vector';
		shape: string;
		[field: string]: string;
	}

	function draftOf(setup: AnySetup | undefined): Draft {
		const filled: Record<string, string | undefined> =
			setup !== undefined
				? { ...setup }
				: panel === 'atlas'
					? prefillAtlas(suggestions)
					: panel === 'graph'
						? prefillGraph(suggestions)
						: prefillTree(suggestions);
		const draft: Draft = {
			place: filled.place === 'vector' ? 'vector' : 'columns',
			shape: filled.shape ?? (panel === 'graph' ? 'edges' : 'parent'),
			separator: filled.separator ?? '/',
		};
		for (const [key, value] of Object.entries(filled)) {
			if (typeof value === 'string' && !['place', 'shape', 'separator'].includes(key))
				draft[key] = value;
		}
		return draft;
	}

	// The form edits its own copy; it opens on the set-up in force, or on the suggestions.
	// svelte-ignore state_referenced_locally
	let draft = $state<Draft>(draftOf(current));

	const NUMERIC = ['integer', 'float', 'decimal'];
	const KEYS = ['text', 'integer'];
	const LABELS = ['text', 'integer', 'float', 'decimal', 'boolean', 'date', 'timestamp'];

	interface Field {
		key: string;
		label: string;
		kinds: string[];
		required: boolean;
		candidates: Candidate<string>[];
		hint?: string;
	}

	const fields = $derived.by((): Field[] => {
		const s = suggestions;
		if (panel === 'atlas') {
			const place: Field[] =
				draft.place === 'vector'
					? [{ key: 'vector', label: 'Vector', kinds: ['vector'], required: true, candidates: [] }]
					: [
							{ key: 'x', label: 'Across (x)', kinds: NUMERIC, required: true, candidates: [] },
							{ key: 'y', label: 'Up (y)', kinds: NUMERIC, required: true, candidates: [] },
						];
			return [
				...place,
				{
					key: 'color',
					label: 'Colour by',
					kinds: ['text', 'boolean', ...NUMERIC],
					required: false,
					candidates: s.atlas.color,
				},
				{ key: 'label', label: 'Label', kinds: LABELS, required: false, candidates: s.atlas.label },
			];
		}
		if (panel === 'graph') {
			const self = draft.shape === 'self';
			return [
				{ key: 'source', label: self ? 'Id' : 'From', kinds: KEYS, required: true, candidates: [] },
				{
					key: 'target',
					label: self ? 'Points to' : 'To',
					kinds: KEYS,
					required: true,
					candidates: [],
				},
				{
					key: 'relation',
					label: 'Relation',
					kinds: ['text', 'integer', 'boolean'],
					required: false,
					candidates: s.graph.relation,
				},
				{
					key: 'weight',
					label: 'Weight',
					kinds: NUMERIC,
					required: false,
					candidates: s.graph.weight,
				},
				{
					key: 'label',
					label: self ? 'Node label' : 'Label of the “from” node',
					kinds: LABELS,
					required: false,
					candidates: s.graph.label,
				},
				{
					key: 'group',
					label: self ? 'Colour by' : 'Colour the “from” node by',
					kinds: ['text', 'integer', 'boolean'],
					required: false,
					candidates: s.graph.group,
				},
			];
		}
		if (draft.shape === 'path') {
			return [
				{ key: 'node', label: 'Path', kinds: ['text'], required: true, candidates: [] },
				{ key: 'size', label: 'Size', kinds: NUMERIC, required: false, candidates: s.tree.size },
			];
		}
		return [
			{ key: 'node', label: 'Id', kinds: KEYS, required: true, candidates: [] },
			{ key: 'parent', label: 'Parent', kinds: KEYS, required: true, candidates: [] },
			{ key: 'label', label: 'Label', kinds: LABELS, required: false, candidates: s.tree.label },
			{ key: 'size', label: 'Size', kinds: NUMERIC, required: false, candidates: s.tree.size },
		];
	});

	/** One way the schema suggests to place, link or nest the rows, and whether the form holds it now. */
	interface Lead {
		label: string;
		reason: string;
		isPicked: boolean;
		apply: () => void;
	}

	/** The main role's candidates: where the points sit, how the rows link, how they nest. */
	const leads = $derived.by((): Lead[] => {
		const s = suggestions;
		const lead = (label: string, reason: string, value: object): Lead => ({
			label,
			reason,
			isPicked: Object.entries(value).every(([key, of]) => draft[key] === of),
			apply: () => (draft = { ...draft, ...value } as Draft),
		});
		if (panel === 'atlas')
			return s.atlas.place.map((c) =>
				lead(
					c.value.place === 'vector' ? c.value.vector : `${c.value.x}, ${c.value.y}`,
					c.reason,
					c.value,
				),
			);
		if (panel === 'graph')
			return s.graph.links.map((c) =>
				lead(`${c.value.source} → ${c.value.target}`, c.reason, c.value),
			);
		return s.tree.nesting.map((c) =>
			lead(
				c.value.shape === 'path'
					? `${c.value.node} (split at “${c.value.separator}”)`
					: `${c.value.node}, each under its ${c.value.parent}`,
				c.reason,
				c.value,
			),
		);
	});

	/** The columns that can play `field`'s part: those suggested for it, each with why, then the rest. */
	function options(field: Field): ColumnOption[] {
		const fits = profile.columns.filter((col) => field.kinds.includes(col.kind));
		const why = new Map(field.candidates.map((c) => [c.value, c.reason]));
		const option = ({ name, kind }: (typeof fits)[number]): ColumnOption => {
			const reason = why.get(name);
			return reason === undefined ? { name, kind } : { name, kind, reason };
		};
		const suggested = field.candidates.flatMap((c) => fits.filter((col) => col.name === c.value));
		return [...suggested, ...fits.filter((col) => !why.has(col.name))].map(option);
	}

	/** The set-up the draft names, or why it cannot be confirmed yet. */
	const result = $derived.by((): { setup: AnySetup } | { missing: string } => {
		const empty = fields.find((f) => f.required && !draft[f.key]);
		if (empty) return { missing: `Pick the ${empty.label.toLowerCase()} column.` };
		const picked: Record<string, string> = {};
		for (const f of fields) if (draft[f.key]) picked[f.key] = draft[f.key]!;
		if (panel === 'atlas') {
			return { setup: { place: draft.place, ...picked } as AtlasSetup };
		}
		if (panel === 'graph') return { setup: { shape: draft.shape, ...picked } as GraphSetup };
		if (draft.shape === 'path') {
			if (!draft.separator) return { missing: 'Name the separator between a path’s levels.' };
			return { setup: { shape: 'path', separator: draft.separator, ...picked } as TreeSetup };
		}
		return { setup: { shape: 'parent', ...picked } as TreeSetup };
	});

	const args = $derived({ dataset, table: profile.table, version: writtenVersion(profile) });
	/** How long the columns stay unchanged before the check is asked. */
	const CHECK_AFTER_MS = 600;
	/** The draft's set-up as text, and the last one that stayed unchanged for `CHECK_AFTER_MS`. */
	const pending = $derived('setup' in result ? JSON.stringify(result.setup) : null);
	let settled = $state<string | null>(null);
	$effect(() => {
		const next = pending;
		const timer = setTimeout(() => (settled = next), CHECK_AFTER_MS);
		return () => clearTimeout(timer);
	});
	type Checked =
		| { graph: ReturnType<typeof graphCheck>; tree?: undefined }
		| { tree: ReturnType<typeof treeCheck>; graph?: undefined }
		| null;
	/** What the settled draft's columns hold in the profile's sample. */
	const check: Checked = $derived(
		!('setup' in result) || settled !== pending || panel === 'atlas'
			? null
			: panel === 'graph'
				? { graph: graphCheck({ ...args, setup: result.setup as GraphSetup }) }
				: { tree: treeCheck({ ...args, setup: result.setup as TreeSetup }) },
	);

	const n = (value: number): string => value.toLocaleString();

	/** What the read says, each a warning where it is one. */
	const findings = $derived.by((): { text: string; warn: boolean }[] => {
		if (check === null) return [];
		if (check.graph) {
			const d = check.graph.current;
			if (!d) return [];
			const self = draft.shape === 'self';
			return [
				{
					text: `Distinct nodes: ${n(d.nodes)}; distinct edges: ${n(d.edges)}`,
					warn: d.edges === 0,
				},
				{
					text: self
						? `“Points to” values that match no id: ${n(d.unmatched_targets)} (not drawn)`
						: `“To” values that never appear as a “from”: ${n(d.unmatched_targets)}`,
					warn: self && d.unmatched_targets > 0,
				},
				{ text: `Rows that point to themselves: ${n(d.self_loops)}`, warn: d.self_loops > 0 },
				{ text: `Rows with an empty end, left out: ${n(d.null_rows)}`, warn: d.null_rows > 0 },
				...(d.dropped_weights > 0
					? [
							{
								text: `Rows whose weight is no finite number, left out: ${n(d.dropped_weights)}`,
								warn: true,
							},
						]
					: []),
				...(d.mixed_types
					? [
							{
								text: 'The from and to columns hold different kinds of value: the integer 1 and the text “1” are two nodes',
								warn: true,
							},
						]
					: []),
				...(d.clipped_keys > 0
					? [{ text: `Ids longer than the viewer reads, cut: ${n(d.clipped_keys)}`, warn: true }]
					: []),
				...(d.cut_edges > 0 || d.cut_nodes > 0
					? [
							{
								text: `Too many to draw: the ${n(d.edges - d.cut_edges)} heaviest edges are kept; ${n(d.cut_edges)} edges and ${n(d.cut_nodes)} nodes are left out`,
								warn: true,
							},
						]
					: []),
			];
		}
		const d = check.tree?.current;
		if (!d) return [];
		return [
			{ text: `Nodes: ${n(d.nodes)}; levels: ${d.depth}`, warn: d.nodes === 0 },
			...(draft.shape === 'parent'
				? [
						{ text: `Roots: ${n(d.roots)}`, warn: d.roots === 0 },
						{
							text: `Rows whose parent is no row (shown at the top): ${n(d.orphans)}`,
							warn: d.orphans > 0,
						},
						{
							text: `Rows on a cycle no root reaches, left out: ${n(d.cycles)}`,
							warn: d.cycles > 0,
						},
					]
				: []),
			{
				text: `Rows with no ${draft.shape === 'path' ? 'path' : 'id'}, left out: ${n(d.null_rows)}`,
				warn: d.null_rows > 0,
			},
			...(d.dropped_sizes > 0
				? [
						{
							text: `Rows whose size is no finite number, left out: ${n(d.dropped_sizes)}`,
							warn: true,
						},
					]
				: []),
			...(d.clipped > 0
				? [{ text: `Values longer than the viewer reads, cut: ${n(d.clipped)}`, warn: true }]
				: []),
			...(d.cut_nodes > 0
				? [{ text: `Smaller nodes folded into “more”: ${n(d.cut_nodes)}`, warn: true }]
				: []),
		];
	});

	const extent = $derived(
		check === null
			? null
			: check.graph
				? (check.graph.current?.extent ?? null)
				: (check.tree?.current?.extent ?? null),
	);
	const checkRead = $derived(check === null ? null : (check.graph ?? check.tree ?? null));

	const TITLES: Record<SetupPanel, string> = {
		atlas: 'Set up the atlas',
		graph: 'Set up the graph',
		tree: 'Set up the tree',
	};
	const SHAPES: Record<
		SetupPanel,
		{ value: string; label: string; hint: string; icon: typeof Move }[]
	> = {
		atlas: [
			{
				value: 'columns',
				label: 'Two numeric columns',
				hint: 'each row sits at its x and y',
				icon: Move,
			},
			{
				value: 'vector',
				label: 'One vector column',
				hint: 'projected to two dimensions (PCA)',
				icon: Waypoints,
			},
		],
		graph: [
			{
				value: 'edges',
				label: 'Each row is an edge',
				hint: 'a from and a to column',
				icon: ArrowRightLeft,
			},
			{
				value: 'self',
				label: 'Each row points to another',
				hint: 'an id and a points-to column',
				icon: CornerDownRight,
			},
		],
		tree: [
			{
				value: 'parent',
				label: 'An id and a parent',
				hint: 'each row names its parent row',
				icon: GitFork,
			},
			{
				value: 'path',
				label: 'One path column',
				hint: 'levels joined by a separator',
				icon: FolderTree,
			},
		],
	};
	const shapeKey = $derived(panel === 'atlas' ? 'place' : 'shape');

	const required = $derived(fields.filter((field) => field.required));
	const optional = $derived(fields.filter((field) => !field.required));
	const VERBS: Record<SetupPanel, string> = {
		atlas: 'Place each point by',
		graph: 'Link rows by',
		tree: 'Nest rows by',
	};

	function confirm(event: SubmitEvent): void {
		event.preventDefault();
		if ('setup' in result) onconfirm(result.setup);
	}
</script>

{#snippet picker(field: Field)}
	{@const choices = options(field)}
	{@const chosen = choices.find((c) => c.name === draft[field.key] && c.reason !== undefined)}
	<div class="flex min-w-0 flex-col gap-1">
		<span class="text-xs">{field.label}</span>
		<ColumnPicker
			label={field.label}
			value={draft[field.key] ?? ''}
			options={choices}
			none={field.required ? undefined : 'None'}
			onpick={(name) => (draft = { ...draft, [field.key]: name })}
		/>
		{#if chosen}
			<span class="text-muted-foreground truncate text-xs" title={chosen.reason}
				>Suggested: {chosen.reason}</span
			>
		{:else if choices.length === 0}
			<span class="text-muted-foreground text-xs">No column of this table can be one.</span>
		{/if}
	</div>
{/snippet}

{#snippet heading(text: string, headingId?: string)}
	<h4 id={headingId} class="text-muted-foreground text-[0.6875rem] tracking-[0.07em] uppercase">
		{text}
	</h4>
{/snippet}

<form class="flex min-h-full flex-col text-sm" aria-labelledby="{id}-title" onsubmit={confirm}>
	<div class="mx-auto flex w-full max-w-xl flex-1 flex-col gap-6 px-4 pt-6 pb-8">
		<header class="flex flex-col gap-1">
			<h3 id="{id}-title" class="text-foreground text-lg leading-tight">{TITLES[panel]}</h3>
			<p class="text-muted-foreground text-xs">
				From the columns of <span class="text-foreground font-mono">{profile.table}</span>. Nothing
				is written to the table.
			</p>
		</header>

		{#if leads.length > 0}
			<section aria-labelledby="{id}-suggested" class="flex flex-col gap-2">
				{@render heading('Suggested from the schema', `${id}-suggested`)}
				<ul class="flex flex-col gap-1">
					{#each leads as lead (lead.label)}
						<li>
							<button
								type="button"
								aria-pressed={lead.isPicked}
								class={[
									'focus-visible:ring-ring flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors duration-(--duration-fast) outline-none focus-visible:ring-2',
									lead.isPicked
										? 'bg-secondary shadow-[inset_2px_0_0_0_var(--primary)]'
										: 'bg-background hover:bg-accent',
								]}
								onclick={lead.apply}
							>
								<Sparkles
									class={[
										'size-4 shrink-0',
										lead.isPicked ? 'text-primary' : 'text-muted-foreground',
									]}
									aria-hidden="true"
								/>
								<span class="flex min-w-0 flex-1 flex-col gap-0.5">
									<span class="text-foreground truncate font-mono text-xs">{lead.label}</span>
									<span class="text-muted-foreground text-xs">{lead.reason}</span>
								</span>
								{#if lead.isPicked}
									<Check class="text-primary size-4 shrink-0" aria-hidden="true" />
								{/if}
							</button>
						</li>
					{/each}
				</ul>
				{#if leads.length > 1 && !leads.some((lead) => lead.isPicked)}
					<p class="text-muted-foreground text-xs">
						More than one fits, so none is filled in: choose one, or pick the columns below.
					</p>
				{/if}
			</section>
		{/if}

		<fieldset class="flex min-w-0 flex-col gap-2">
			<legend class="text-muted-foreground mb-2 text-[0.6875rem] tracking-[0.07em] uppercase"
				>{VERBS[panel]}</legend
			>
			<div class="grid grid-cols-2 gap-1">
				{#each SHAPES[panel] as shape (shape.value)}
					{@const isOn = draft[shapeKey] === shape.value}
					{@const Icon = shape.icon}
					<label
						class={[
							'has-focus-visible:ring-ring flex cursor-pointer items-start gap-2.5 p-3 transition-colors duration-(--duration-fast) has-focus-visible:ring-2',
							isOn
								? 'bg-secondary shadow-[inset_0_-2px_0_0_var(--primary)]'
								: 'bg-background hover:bg-accent',
						]}
					>
						<input
							type="radio"
							name="{id}-shape"
							value={shape.value}
							checked={isOn}
							onchange={() => (draft = { ...draft, [shapeKey]: shape.value })}
							class="sr-only"
						/>
						<Icon
							class={['mt-0.5 size-4 shrink-0', isOn ? 'text-primary' : 'text-muted-foreground']}
							aria-hidden="true"
						/>
						<span class="flex min-w-0 flex-col gap-0.5">
							<span class="text-foreground leading-tight">{shape.label}</span>
							<span class="text-muted-foreground text-xs">{shape.hint}</span>
						</span>
					</label>
				{/each}
			</div>
			<div class="grid grid-cols-2 gap-3 pt-1">
				{#each required as field (field.key)}{@render picker(field)}{/each}
				{#if panel === 'tree' && draft.shape === 'path'}
					<div class="flex flex-col gap-1">
						<label class="text-xs" for="{id}-separator">Separator</label>
						<Input
							id="{id}-separator"
							maxlength={8}
							class="h-7 font-mono"
							value={draft.separator}
							oninput={(e) => (draft = { ...draft, separator: e.currentTarget.value })}
						/>
					</div>
				{/if}
			</div>
		</fieldset>

		{#if optional.length > 0}
			<section class="flex flex-col gap-2" aria-labelledby="{id}-optional">
				{@render heading('Optional', `${id}-optional`)}
				<div class="grid grid-cols-2 gap-3">
					{#each optional as field (field.key)}{@render picker(field)}{/each}
				</div>
			</section>
		{/if}

		{#if checkRead}
			<section aria-labelledby="{id}-check" class="flex flex-col gap-2 text-xs" role="status">
				{@render heading('What these columns hold', `${id}-check`)}
				{#if checkRead.error && !checkRead.current}
					<p class="text-destructive-ink">
						These columns could not be read: {failureText(checkRead.error)}
					</p>
				{:else if !checkRead.current}
					<p class="sr-only">Reading a sample of the table…</p>
					<Skeleton class="h-3 w-2/5" />
					<Skeleton class="h-3 w-3/5" />
				{:else}
					<ul class="flex flex-col gap-1.5">
						{#each findings as finding (finding.text)}
							<li class="flex items-start gap-2">
								{#if finding.warn}
									<TriangleAlert
										class="text-warning mt-px size-3.5 shrink-0"
										aria-label="Look at this"
									/>
								{:else}
									<Check class="text-muted-foreground mt-px size-3.5 shrink-0" aria-hidden="true" />
								{/if}
								<span class={finding.warn ? 'text-foreground' : 'text-muted-foreground'}
									>{finding.text}</span
								>
							</li>
						{/each}
					</ul>
					{#if extent}
						<p class="text-muted-foreground">
							{extent.sampled
								? `In a sample of ${n(extent.read)} of the table’s ${n(extent.total)} rows; the drawn view reads more.`
								: `In all ${n(extent.total)} rows.`}
						</p>
					{/if}
				{/if}
			</section>
		{/if}
	</div>

	<!-- Kept in sight whatever the form's length, so what was suggested is drawn with one press. -->
	<footer class="bg-card border-border sticky bottom-0 border-t">
		<div class="mx-auto flex w-full max-w-xl items-center justify-end gap-2 px-4 py-3">
			{#if 'missing' in result}
				<span class="text-muted-foreground mr-auto text-xs">{result.missing}</span>
			{/if}
			{#if oncancel}
				<Button type="button" variant="ghost" size="sm" onclick={oncancel}
					>Keep the current set-up</Button
				>
			{/if}
			<Button type="submit" size="sm" disabled={'missing' in result}>
				{panel === 'atlas'
					? 'Draw the atlas'
					: panel === 'graph'
						? 'Draw the graph'
						: 'Draw the tree'}
			</Button>
		</div>
	</footer>
</form>
