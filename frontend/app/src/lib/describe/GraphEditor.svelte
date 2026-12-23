<script lang="ts">
	/**
	 * The graph of a description, stated by the person: its node types, then the relationships between them, a line each,
	 * and the one pressed opened to say which table and columns it is read from. It starts from what the tables suggest,
	 * or from nothing. What each choice offers is what the save takes (`graph-form.ts`).
	 */
	import { ChevronDown, ChevronRight, Plus, X } from '@lucide/svelte';
	import type { GraphDecl } from '@workbench/explorer-api/descriptor';
	import { Button } from '@ui-kit/core/button';
	import { Checkbox } from '@ui-kit/core/checkbox';
	import { Input } from '@ui-kit/core/input';
	import { Select } from '@ui-kit/core/select';
	import type { AnswerValue } from '#lib/api/descriptors.api.ts';
	import {
		NO_GRAPH_YET,
		UNSAID_PASSAGE,
		addNode,
		addRelationship,
		changeNode,
		changeRelationship,
		columnsFor,
		dropNode,
		dropRelationship,
		endColumns,
		graphText,
		isHeld,
		nameNode,
		nameProblem,
		nodeOver,
		type FormTable,
	} from './graph-form.ts';

	let {
		graph,
		offered,
		tables,
		onanswer,
	}: {
		graph: GraphDecl | null;
		/** What the tables suggest, to start from. */
		offered: readonly GraphDecl[];
		tables: readonly FormTable[];
		onanswer: (value: AnswerValue) => void;
	} = $props();

	/** The part opened, by its list and place: one at a time, so the form stays as short as its lines. */
	let opened = $state<string | null>(null);
	/** A name typed for a node type that another one holds, which the graph does not take. */
	let refused = $state<{ part: string; name: string } | null>(null);
	/** What the part whose name is being typed was called before. */
	let before = '';
	const uid = $props.id();

	const NONE = '';
	const picks = (columns: readonly string[], optional = false) => [
		...(optional ? [{ value: NONE, label: 'None' }] : []),
		...columns.map((column) => ({ value: column, label: column })),
	];
	const tableNames = $derived(tables.map((table) => table.name));

	/** Why no column names the `label` end of a relationship: its node type has no key yet, or no column is of its type. */
	const unkeyed = (label: string): string =>
		graph?.nodes.find((node) => node.label === label)?.key
			? 'No column fits'
			: `${label} has no key yet`;

	/** The graph with a part more or less, `part` the one then opened: the others stand at other places than they did. */
	function restate(to: GraphDecl | null, part: string | null = null): void {
		onanswer(to);
		opened = part;
		refused = null;
	}
</script>

{#snippet line(title: string, control: import('svelte').Snippet)}
	<div class="flex min-h-7 items-center gap-2">
		<span class="text-muted-foreground w-20 shrink-0">{title}</span>
		<!-- The control as wide as the line leaves it, its value cut rather than the line grown. -->
		<div
			class="grid min-w-0 flex-1 [&_[data-slot=select-trigger]]:h-7 [&_[data-slot=select-trigger]]:min-w-0 [&_[data-slot=select-trigger]]:text-xs [&_[data-slot=select-trigger]>span]:truncate"
		>
			{@render control()}
		</div>
	</div>
{/snippet}

{#snippet pick(
	title: string,
	of: string,
	value: string | null,
	columns: readonly string[],
	onpick: (value: string) => void,
	optional = false,
	none = 'No column fits',
)}
	{#snippet control()}
		<Select
			bind:value={() => value ?? NONE, onpick}
			options={picks(columns, optional)}
			ariaLabel="{title} of {of}"
			placeholder={columns.length === 0 ? none : optional ? 'None' : 'Choose'}
			disabled={columns.length === 0}
		/>
	{/snippet}
	{@render line(title, control)}
{/snippet}

{#snippet called(
	part: string,
	of: string,
	value: string,
	onname: (typed: string) => void,
	held: (typed: string) => boolean = () => false,
)}
	{@const taken = refused?.part === part ? refused.name : null}
	{@const problem = nameProblem(value)}
	{#snippet control()}
		<Input
			class="h-7 text-xs md:text-xs"
			value={taken ?? value}
			maxlength={64}
			aria-label="What {of} is called"
			aria-invalid={problem !== null || taken !== null}
			aria-describedby={taken === null ? undefined : `${uid}-${part}-taken`}
			title={problem ?? undefined}
			onfocus={() => (before = value)}
			oninput={(event: Event) => {
				const typed = (event.currentTarget as HTMLInputElement).value;
				refused = held(typed) ? { part, name: typed } : null;
				onname(typed);
			}}
		/>
	{/snippet}
	{@render line('Called', control)}
	{#if taken !== null}
		<p id="{uid}-{part}-taken" class="text-destructive leading-relaxed" role="status">
			Another node type is called {taken || 'nothing'}: this one is still called {value}.
		</p>
	{/if}
{/snippet}

{#snippet head(part: string, name: string, says: string, ondrop: () => void)}
	<div class="flex items-center">
		<button
			type="button"
			class="hover:bg-accent focus-visible:ring-ring flex min-h-7 min-w-0 flex-1 items-center gap-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset"
			aria-expanded={opened === part}
			aria-controls="{uid}-{part}"
			onclick={() => (opened = opened === part ? null : part)}
		>
			{#if opened === part}<ChevronDown class="text-muted-foreground size-3 shrink-0" />{:else}<ChevronRight
					class="text-muted-foreground size-3 shrink-0"
				/>{/if}
			<span class="text-foreground max-w-1/2 shrink-0 truncate" title={name}
				>{name || 'Unnamed'}</span
			>
			<span class="text-muted-foreground truncate font-mono text-[11px]" title={says}>{says}</span>
		</button>
		<Button variant="ghost" size="icon-xs" aria-label="Remove {name}" onclick={ondrop}><X /></Button
		>
	</div>
{/snippet}

{#if graph === null}
	<div class="flex flex-col items-start gap-1.5">
		{#each offered as candidate (graphText(candidate))}
			<Button variant="outline" size="xs" onclick={() => restate(candidate)}
				>Start from the suggestion</Button
			>
			<p class="text-muted-foreground">{graphText(candidate)}</p>
		{/each}
		<Button
			variant={offered.length > 0 ? 'ghost' : 'outline'}
			size="xs"
			disabled={tables.length === 0}
			onclick={() => restate(addNode(NO_GRAPH_YET, tables), 'node-0')}
			><Plus />{offered.length > 0 ? 'Start from nothing' : 'State a graph'}</Button
		>
	</div>
{:else}
	<div class="flex flex-col gap-3">
		<section aria-labelledby="{uid}-nodes">
			<div class="flex items-center justify-between">
				<h5 id="{uid}-nodes" class="text-muted-foreground text-[11px]">Node types</h5>
				<Button
					variant="ghost"
					size="xs"
					aria-label="Add a node type"
					onclick={() => restate(addNode(graph, tables), `node-${graph.nodes.length}`)}
					><Plus />Add</Button
				>
			</div>
			<ul>
				{#each graph.nodes as node, i (i)}
					{@const change = (to: Parameters<typeof changeNode>[2]) =>
						onanswer(changeNode(graph, i, to))}
					{@const keys = columnsFor(tables, node.table, 'key')}
					{@const texts = columnsFor(tables, node.table, 'text')}
					<li>
						{@render head(`node-${i}`, node.label, node.table, () => restate(dropNode(graph, i)))}
						{#if opened === `node-${i}`}
							<div id="{uid}-node-{i}" class="flex flex-col gap-1 pt-1 pb-2 pl-4.5">
								{@render called(
									`node-${i}`,
									'the node type',
									node.label,
									(typed) => onanswer(nameNode(graph, i, typed, before)),
									(typed) => isHeld(graph, i, typed),
								)}
								{@render pick('Table', node.label, node.table, tableNames, (table) =>
									change(nodeOver(table, tables, node)),
								)}
								{@render pick('Key', node.label, node.key, keys, (key) => change({ key }))}
								{#if node.passage === null}
									{@render pick(
										'Name',
										node.label,
										node.name,
										keys,
										(name) => change({ name: name || null }),
										true,
									)}
									{@render pick(
										'Type',
										node.label,
										node.type,
										texts,
										(type) => change({ type: type || null }),
										true,
									)}
									{@render pick(
										'Ranked by',
										node.label,
										node.rank,
										columnsFor(tables, node.table, 'whole'),
										(rank) => change({ rank: rank || null }),
										true,
									)}
								{:else}
									{@const says = node.passage}
									{@const part = (to: Partial<typeof says>) =>
										change({ passage: { ...says, ...to } })}
									{@const numbers = columnsFor(tables, node.table, 'number')}
									{@render pick('Document', node.label, says.document, keys, (document) =>
										part({ document }),
									)}
									{@render pick('Text', node.label, says.text, texts, (text) => part({ text }))}
									{@render pick(
										'Title',
										node.label,
										says.title,
										texts,
										(title) => part({ title: title || null }),
										true,
									)}
									{@render pick(
										'Start, in s',
										node.label,
										says.start,
										numbers,
										(start) => part({ start: start || null }),
										true,
									)}
									{@render pick(
										'End, in s',
										node.label,
										says.end,
										numbers,
										(end) => part({ end: end || null }),
										true,
									)}
								{/if}
								<label class="flex min-h-7 items-center gap-2">
									<Checkbox
										checked={node.passage !== null}
										onCheckedChange={(on) => change({ passage: on ? UNSAID_PASSAGE : null })}
									/>
									<span>Passages the others are found in, not drawn</span>
								</label>
							</div>
						{/if}
					</li>
				{/each}
			</ul>
		</section>
		<section aria-labelledby="{uid}-relationships">
			<div class="flex items-center justify-between">
				<h5 id="{uid}-relationships" class="text-muted-foreground text-[11px]">Relationships</h5>
				<Button
					variant="ghost"
					size="xs"
					aria-label="Add a relationship"
					disabled={graph.nodes.length === 0}
					onclick={() =>
						restate(addRelationship(graph, tables), `relationship-${graph.relationships.length}`)}
					><Plus />Add</Button
				>
			</div>
			<ul>
				{#each graph.relationships as r, i (i)}
					{@const change = (to: Parameters<typeof changeRelationship>[2]) =>
						onanswer(changeRelationship(graph, i, to))}
					{@const labels = graph.nodes.map((node) => node.label)}
					{@const texts = columnsFor(tables, r.table, 'text')}
					<li>
						{@render head(`relationship-${i}`, r.type, `${r.source} → ${r.target}`, () =>
							restate(dropRelationship(graph, i)),
						)}
						{#if opened === `relationship-${i}`}
							<div id="{uid}-relationship-{i}" class="flex flex-col gap-1 pt-1 pb-2 pl-4.5">
								{@render called(`relationship-${i}`, 'the relationship', r.type, (type) =>
									change({ type }),
								)}
								{@render pick('Table', r.type, r.table, tableNames, (table) =>
									change({ table, source_key: '', target_key: '', kind: null, description: null }),
								)}
								{@render pick('From', r.type, r.source, labels, (source) =>
									change({ source, source_key: '' }),
								)}
								{@render pick(
									'From key',
									r.type,
									r.source_key,
									endColumns(tables, graph, r.table, r.source),
									(source_key) => change({ source_key }),
									false,
									unkeyed(r.source),
								)}
								{@render pick('To', r.type, r.target, labels, (target) =>
									change({ target, target_key: '' }),
								)}
								{@render pick(
									'To key',
									r.type,
									r.target_key,
									endColumns(tables, graph, r.table, r.target),
									(target_key) => change({ target_key }),
									false,
									unkeyed(r.target),
								)}
								{@render pick(
									'Type',
									r.type,
									r.kind,
									texts,
									(kind) => change({ kind: kind || null }),
									true,
								)}
								{@render pick(
									'Says',
									r.type,
									r.description,
									texts,
									(description) => change({ description: description || null }),
									true,
								)}
							</div>
						{/if}
					</li>
				{/each}
			</ul>
		</section>
		<Button variant="ghost" size="xs" class="self-start" onclick={() => restate(null)}
			>Leave the graph out</Button
		>
	</div>
{/if}
