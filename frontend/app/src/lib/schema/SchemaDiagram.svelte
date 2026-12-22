<script lang="ts">
	/**
	 * The schema as cards joined by wires (`diagram.ts` says where each stands): a wire runs from the field that names
	 * another table's row to the field it names, dashed where it is only suggested. Pointing at a card or a wire, or
	 * moving the focus into a card, lights its connections and dims the rest. The wires are decoration to a screen
	 * reader: each field's mark says what it names, and so does the list.
	 *
	 * A role of the description pointed at beside it (`marked`) lights where it sits and where else it could, in place of
	 * what the pointer is on; and with `picking`, a role is given to a column or a table on its card.
	 */
	import type { DatasetSchema, SchemaConnection } from '#lib/api/datasets.api.ts';
	import type { Lit, Picking } from '#lib/describe/picking.ts';
	import type { Diagram } from './diagram.ts';
	import SchemaCard from './SchemaCard.svelte';
	import { connectionText } from './words.ts';

	let {
		schema,
		diagram,
		scale,
		unfolded,
		onfold,
		onopen,
		opens,
		marked = null,
		picking = null,
		faults = null,
	}: {
		schema: Pick<DatasetSchema, 'connections'>;
		diagram: Diagram;
		scale: number;
		unfolded: ReadonlySet<string>;
		onfold: (table: string) => void;
		onopen: (table: string) => void;
		opens: (table: string) => string;
		marked?: Lit | null;
		picking?: Picking | null;
		/** What the last check found at fault, by `<table>.<column>`. */
		faults?: ReadonlyMap<string, readonly string[]> | null;
	} = $props();

	/** What the reader points at: a table, or one connection. */
	let pointed = $state.raw<{ table: string } | { connection: SchemaConnection } | null>(null);

	const connections = $derived.by((): readonly SchemaConnection[] => {
		if (pointed === null || marked !== null) return [];
		if ('connection' in pointed) return [pointed.connection];
		const { table } = pointed;
		return diagram.wires
			.map((wire) => wire.connection)
			.filter((c) => c.table === table || c.references === table);
	});
	/** Each table lit, with the fields of it that are joined; a table joined to nothing dims nothing. */
	const lit = $derived.by(() => {
		const out = new Map<string, Set<string>>();
		const add = (table: string, columns: readonly string[]): void => {
			const held = out.get(table) ?? new Set<string>();
			for (const column of columns) held.add(column);
			out.set(table, held);
		};
		for (const c of connections) {
			add(c.table, c.columns);
			add(c.references, c.referenced_columns);
		}
		for (const { table } of [...(marked?.on ?? []), ...(marked?.could ?? [])]) add(table, []);
		for (const { table, column } of marked?.on ?? []) if (column !== null) add(table, [column]);
		return out;
	});
	const none: ReadonlySet<string> = new Set();
	const line = (points: readonly (readonly [number, number])[]): string =>
		points.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x} ${y}`).join('');
	/** The head at the end of a wire, on the field it names. */
	const head = (points: readonly (readonly [number, number])[]): string => {
		const [x, y] = points.at(-1)!;
		const from = points.at(-2)![0];
		const back = from < x ? -6 : 6;
		return `M${x} ${y}L${x + back} ${y - 4}L${x + back} ${y + 4}Z`;
	};
	/** The lit wires last, so none is drawn under one that is dimmed. */
	const wires = $derived(
		diagram.wires
			.map((wire) => ({ ...wire, on: connections.includes(wire.connection) }))
			.sort((a, b) => Number(a.on) - Number(b.on)),
	);
	const key = (c: SchemaConnection): string =>
		`${c.table}.${c.columns.join()}>${c.references}.${c.referenced_columns.join()}`;
</script>

<div
	class="relative mx-auto"
	style:width="{diagram.width * scale}px"
	style:height="{diagram.height * scale}px"
>
	<div
		class="absolute top-0 left-0 origin-top-left"
		style:width="{diagram.width}px"
		style:height="{diagram.height}px"
		style:transform={scale === 1 ? undefined : `scale(${scale})`}
	>
		{#if diagram.graph}
			<div
				class="bg-muted/60 absolute rounded-xl"
				style:left="{diagram.graph.x}px"
				style:top="{diagram.graph.y}px"
				style:width="{diagram.graph.width}px"
				style:height="{diagram.graph.height}px"
			>
				<span
					class="text-muted-foreground absolute top-2 text-xs"
					style:left="{Math.min(...diagram.cards.map((c) => c.x)) - diagram.graph.x}px"
					>Knowledge graph</span
				>
			</div>
		{/if}
		<svg
			width={diagram.width}
			height={diagram.height}
			class="absolute top-0 left-0"
			aria-hidden="true"
			data-schema-wires
		>
			{#each wires as { connection, points, on } (key(connection))}
				<g
					role="presentation"
					data-schema-wire={key(connection)}
					data-on={on || undefined}
					class={[
						'transition-opacity duration-(--duration-fast)',
						on ? 'text-primary' : 'text-field-line',
						connections.length > 0 && !on && 'opacity-25',
					]}
					onpointerenter={() => (pointed = { connection })}
					onpointerleave={() => (pointed = null)}
				>
					<title>{connectionText(connection)}</title>
					<path d={line(points)} fill="none" stroke="transparent" stroke-width="8" />
					<path
						d={line(points)}
						fill="none"
						stroke="currentColor"
						stroke-width={on ? 1.5 : 1}
						stroke-dasharray={connection.suggested ? '4 3' : undefined}
					/>
					<path d={head(points)} fill="currentColor" />
				</g>
			{/each}
		</svg>
		<ul aria-label="Tables" class="contents">
			{#each diagram.cards as plan (plan.table.name)}
				{@const name = plan.table.name}
				<li
					class="contents"
					onpointerenter={() => (pointed = { table: name })}
					onpointerleave={() => (pointed = null)}
					onfocusin={() => (pointed = { table: name })}
					onfocusout={() => (pointed = null)}
				>
					<SchemaCard
						{schema}
						{plan}
						lit={lit.get(name) ?? none}
						dimmed={lit.size > 0 && !lit.has(name)}
						on={marked?.on.some((place) => place.table === name) ?? lit.has(name)}
						could={marked?.could ?? []}
						{picking}
						{faults}
						unfolded={unfolded.has(name)}
						onfold={() => onfold(name)}
						onopen={() => onopen(name)}
						opens={opens(name)}
					/>
				</li>
			{/each}
		</ul>
	</div>
</div>
