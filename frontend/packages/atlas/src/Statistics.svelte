<script lang="ts">
	/**
	 * What the points selected are like beside all of them: a card a grouping of the points (their clusters, each
	 * channel), counted from the points the page holds, and one for a number, whose spread the app reads
	 * (`numbers.read`, `lance_atlas`'s `distribution`), one read at a time.
	 *
	 * Both sides are shares, so a small selection stands beside a large whole; the selection is a filled bar and all the
	 * points a line across it, told apart by their shape and not by colour. What a mark stands for, in numbers, is said
	 * beside its chart while the pointer or the keyboard is on it, never over it; a screen reader has each chart's numbers
	 * as a table or in its list.
	 */
	import { untrack } from 'svelte';
	import { Select } from '@ui-kit/core/select';
	import { Button } from '@ui-kit/core/button';
	import type { AtlasState, Picked } from './atlas-state.svelte.ts';
	import { channelLabel } from './atlas-legend.ts';
	import { clusterNames, saidOf } from './atlas-names.ts';
	import { numberWords } from './atlas-numbers.ts';
	import { standsOf } from './points.ts';
	import {
		groupsOf,
		leftOut,
		percent,
		readPicked,
		stepsOf,
		type Distribution,
		type Groups,
		type ReadDistribution,
		type Step,
	} from './statistics.ts';

	let {
		atlas,
		numbers = null,
		channelName = channelLabel,
		heading = 4,
		failure = (error) => (error instanceof Error ? error.message : String(error)),
	}: {
		/** The map's state, whose selection this is of. */
		atlas: AtlasState;
		/** The numbers that can be shown, and how each is read; null where the app has none. `of` says which points they
		 *  are of: what was read is let go of when it changes. */
		numbers?: {
			of: string;
			columns: readonly { name: string; label: string }[];
			read: ReadDistribution;
		} | null;
		/** What a channel is called on screen. */
		channelName?: (name: string) => string;
		/** The level of its charts' headings on the page. */
		heading?: 2 | 3 | 4 | 5 | 6;
		/** What a read that failed is said as. */
		failure?: (error: unknown) => string;
	} = $props();

	/** How many groups a card lists by name. */
	const LISTED = 7;

	interface Card {
		name: string;
		title: string;
		groups: Groups;
		labelOf: (code: number) => string;
	}

	const points = $derived(atlas.points);
	const picked = $derived(atlas.hasSelection ? atlas.picked : null);
	/** Whether each point picked stands for itself alone: else how many are selected is an estimate, and only shares are
	 *  said. */
	const exact = $derived(picked?.stands.every((stand) => stand === 1) ?? false);

	const cards = $derived.by((): Card[] => {
		if (points === null || picked === null) return [];
		const stands = standsOf(points);
		const channels = points.channels ?? {};
		const made: Card[] = [];
		if (points.cluster && picked.cluster) {
			const topic = channels[points.topics?.[0] ?? ''];
			const names = clusterNames(points.cluster, topic ?? null);
			// Clusters that are the topics under another number are not said twice.
			const called = [...names.values()];
			const topics =
				called.every(({ number }) => number !== null) &&
				new Set(called.map(({ text }) => text)).size === called.length;
			if (topic === undefined || !topics)
				made.push({
					name: 'cluster',
					title: 'Cluster',
					groups: groupsOf(
						{ codes: points.cluster, stands },
						{ codes: picked.cluster, stands: picked.stands },
						LISTED,
					),
					labelOf: (code) => {
						if (code < 0) return 'In no cluster';
						return saidOf(names.get(code) ?? { text: `#${code}`, number: null }).replace(
							/^cluster /,
							'',
						);
					},
				});
		}
		for (const [name, { codes, labels }] of Object.entries(channels)) {
			const own = picked.channels[name];
			if (own === undefined) continue;
			// Read again, the points may give a label another code than it had when they were picked.
			const now = new Map(labels.map((label, code) => [label, code]));
			made.push({
				name: `channel ${name}`,
				title: channelName(name),
				groups: groupsOf(
					{ codes, stands },
					{
						codes: own.codes.map((code) => now.get(own.labels[code] ?? '') ?? -1),
						stands: picked.stands,
					},
					LISTED,
				),
				labelOf: (code) => labels[code] || 'No value',
			});
		}
		// A grouping with one group tells a selection from nothing.
		return made.filter(
			({ groups: { rows, rest, none } }) => rows.length + rest.groups + none.groups > 1,
		);
	});

	/** What the shares are from, where that is not every point. */
	const partial = $derived.by(() => {
		if (points === null || points.total === undefined) return null;
		const total = points.total.toLocaleString();
		if (points.sample)
			return `Shares are of all ${total} rows, estimated from the points drawn. The legend counts the points.`;
		let held = points.count;
		if (points.loaded) {
			held = 0;
			for (let i = 0; i < points.count; i++) held += points.loaded[i]!;
		}
		return held < points.total
			? `Groups are counted from ${held.toLocaleString()} of ${total} points.`
			: null;
	});

	// ── a number ──────────────────────────────────────────────────────────────
	const title = $derived(`h${heading}`);
	let picksColumn = $state('');
	const column = $derived(
		numbers?.columns.find((c) => c.name === picksColumn) ?? numbers?.columns[0] ?? null,
	);
	/** What is drawn: all the points' spread, and the selection's once it is read. */
	let drawnNumber = $state.raw<{
		column: string;
		whole: Distribution;
		selected: Distribution | null;
	} | null>(null);
	let reading = $state(false);
	let failed = $state.raw<unknown>(null);
	let tries = $state(0);
	/** All the points' spreads, read once a column of one state of the points. */
	let wholes: { of: string; by: Map<string, Distribution> } = { of: '', by: new Map() };

	const source = $derived(`${numbers?.of ?? ''}\u0000${points?.version ?? ''}`);
	const canRead = $derived(points?.rowid !== undefined);

	$effect(() => {
		const name = column?.name;
		const of = picked;
		void tries;
		void source;
		if (name === undefined || !canRead || of === null) return;
		const { read } = untrack(() => numbers)!;
		const gone = new AbortController();
		untrack(() => {
			if (wholes.of !== source) wholes = { of: source, by: new Map() };
			void readNumber(name, read, of, wholes.by, gone.signal);
		});
		return () => gone.abort();
	});

	async function readNumber(
		name: string,
		read: ReadDistribution,
		of: Picked,
		held: Map<string, Distribution>,
		signal: AbortSignal,
	): Promise<void> {
		reading = true;
		failed = null;
		// The bars of the selection before go at once: they would stand beside this one's groups.
		const known = held.get(name);
		drawnNumber = known ? { column: name, whole: known, selected: null } : null;
		try {
			const whole = known ?? (await read(name, null, signal));
			if (signal.aborted) return;
			held.set(name, whole);
			drawnNumber = { column: name, whole, selected: null };
			const selected = await readPicked(read, name, of, whole, signal);
			if (!signal.aborted) drawnNumber = { column: name, whole, selected };
		} catch (error) {
			if (!signal.aborted) failed = error;
		} finally {
			if (!signal.aborted) reading = false;
		}
	}

	const steps = $derived(
		drawnNumber === null ? [] : stepsOf(drawnNumber.whole, drawnNumber.selected),
	);
	/** The one value selected, where it is one: said as itself, its bar only marking where it lies. */
	const only = $derived.by(() => {
		const own = drawnNumber?.selected;
		return own && own.read - own.missing === 1 ? own.least : null;
	});
	const tallest = $derived(
		Math.max(0, ...steps.flatMap((s) => [only === null ? s.selectedShare : 0, s.allShare])),
	);
	/** All the points' spread as one stepped line, in a box one unit high and a unit a step. */
	const outline = $derived(
		steps
			.map(({ allShare }, i) => {
				const y = 1 - (tallest > 0 ? allShare / tallest : 0);
				return `${i === 0 ? 'M' : 'L'}${i} ${y}L${i + 1} ${y}`;
			})
			.join(''),
	);
	const notes = $derived(
		drawnNumber === null ? [] : leftOut(drawnNumber.whole, drawnNumber.selected),
	);
	/** A step up to 1892 of whole numbers ends with 1891, which is what is said. */
	const last = ({ from, to }: Step): number =>
		drawnNumber?.whole.whole ? Math.max(from, to - 1) : to;
	const value = $derived.by(() => {
		const [from, to] = [steps[0]?.from ?? 0, steps.at(-1)?.to ?? 0];
		return numberWords((to - from) / 32, Math.max(Math.abs(from), Math.abs(to)));
	});
	/** Whether the selection's counts of the number are of all of it, and so can be said. */
	const countedAll = $derived(exact && drawnNumber?.selected?.cut.length === 0);

	// ── what a mark says ──────────────────────────────────────────────────────
	/** The mark pointed at or reached by the keyboard: its card, and its place in it. */
	let at = $state.raw<{ card: string; index: number } | null>(null);
	const on = (card: string): number | null => (at?.card === card ? at.index : null);
	const leave = (card: string): void => void (at?.card === card && (at = null));

	type Mark = Pick<Step, 'selected' | 'selectedShare' | 'allShare'>;
	const ofSelection = (mark: Mark, counted: boolean): string =>
		counted
			? `${mark.selected.toLocaleString()} selected (${percent(mark.selectedShare)})`
			: `${percent(mark.selectedShare)} of the selection`;
	const says = (mark: Mark, counted: boolean): string =>
		`${ofSelection(mark, counted)}, ${percent(mark.allShare)} of all points`;
	const saysStep = (step: Step): string =>
		`${range(step)}: ${drawnNumber?.selected ? says(step, countedAll) : `${percent(step.allShare)} of all points`}`;
	const groupsWords = (n: number): string =>
		n === 1 ? '1 other group' : `${n.toLocaleString()} other groups`;
	const range = (step: Step): string =>
		step.from === last(step) ? value(step.from) : `${value(step.from)} to ${value(last(step))}`;

	function along(card: string, length: number, event: KeyboardEvent): void {
		const now = on(card) ?? -1;
		const next =
			event.key === 'ArrowRight' || event.key === 'ArrowDown'
				? Math.min(length - 1, now + 1)
				: event.key === 'ArrowLeft' || event.key === 'ArrowUp'
					? Math.max(0, now - 1)
					: event.key === 'Home'
						? 0
						: event.key === 'End'
							? length - 1
							: null;
		if (next === null) return;
		event.preventDefault();
		at = { card, index: next };
	}
</script>

{#snippet line()}<path d={outline} class="fill-none" vector-effect="non-scaling-stroke" />{/snippet}

<div class="@container flex flex-col gap-3 px-3 pt-1 pb-3 text-xs" data-atlas-statistics>
	{#if picked === null}
		<p class="text-muted-foreground">Select points on the map to see what they are like.</p>
	{:else}
		<p class="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1">
			<span class="flex items-center gap-1.5"
				><span class="bg-primary h-2 w-3.5 rounded-r-2xs"></span>Selection</span
			>
			<!-- As each kind of chart below draws them: a stepped line over the bars, and a tick across a row. -->
			<span class="flex items-center gap-1.5"
				>{#if column !== null && canRead}<svg
						class="stroke-foreground h-3 w-4 fill-none"
						viewBox="0 0 16 12"
						stroke-width="1.5"
						aria-hidden="true"><path d="M0 10H5V2H11V6H16" /></svg
					>{/if}{#if cards.length > 0}<span class="bg-foreground h-3 w-0.5"></span>{/if}All points</span
			>
			{#if partial}<span>{partial}</span>{/if}
		</p>
		{#if cards.length === 0 && (column === null || !canRead)}
			<p class="text-muted-foreground">Every point has the same value here.</p>
		{/if}
		<div class="grid gap-x-8 gap-y-5 @lg:grid-cols-2 @4xl:grid-cols-3">
			{#if column !== null && canRead}
				{@const now = on('number')}
				<section class="flex min-w-0 flex-col gap-2" aria-label={column.label} aria-busy={reading}>
					<header class="flex h-6 items-center gap-2">
						{#if numbers !== null && numbers.columns.length > 1}
							<Select
								value={column.name}
								options={numbers.columns.map((c) => ({ value: c.name, label: c.label }))}
								ariaLabel="Number shown"
								size="xs"
								onValueChange={(next: string) => (picksColumn = next)}
							/>
						{:else}
							<svelte:element this={title} class="text-foreground truncate font-medium"
								>{column.label}</svelte:element
							>
						{/if}
						{#if only !== null}<p class="text-foreground ml-auto text-sm tabular-nums">
								{value(only)}
							</p>{/if}
					</header>
					{#if failed !== null}
						<div class="flex items-center gap-2" role="alert">
							<span class="text-destructive min-w-0">{failure(failed)}</span>
							<Button variant="outline" size="xs" onclick={() => (tries += 1)}>Try again</Button>
						</div>
					{:else if drawnNumber !== null && steps.length === 0}
						<p class="text-muted-foreground">No row has a value here.</p>
					{:else}
						<!-- One stop for the keyboard, whose arrows go through the steps. -->
						<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
						<div
							class="border-border focus-visible:ring-ring relative flex h-28 items-end border-b outline-none focus-visible:ring-2"
							role="group"
							tabindex="0"
							aria-label="How {column.label} is spread over the selection and over all points; the arrow keys go through its bars"
							onkeydown={(e) => along('number', steps.length, e)}
							onblur={() => leave('number')}
							onpointerleave={() => leave('number')}
						>
							{#each steps as step, i (i)}
								<span
									role="presentation"
									class={['relative flex h-full flex-1 items-end px-px', now === i && 'bg-accent']}
									onpointerenter={() => (at = { card: 'number', index: i })}
								>
									<span
										class="bg-primary w-full rounded-t-2xs"
										style:height="{tallest > 0
											? Math.min(1, step.selectedShare / tallest) * 100
											: 0}%"
										style:min-height={step.selected > 0 ? '2px' : undefined}
									></span>
									<!-- Under the axis, where no bar covers it. -->
									{#if now === i}<span
											class="bg-foreground absolute inset-x-0 -bottom-1 h-0.5"
											data-pointed
										></span>{/if}
								</span>
							{/each}
							{#if steps.length > 0}
								<!-- Cased in the card's own colour, so the line is seen across the bars too. -->
								<svg
									class="pointer-events-none absolute inset-0 size-full overflow-visible"
									viewBox="0 0 {steps.length} 1"
									preserveAspectRatio="none"
									aria-hidden="true"
								>
									<g class="stroke-card" stroke-width="4.5">{@render line()}</g>
									<g class="stroke-foreground" stroke-width="1.5">{@render line()}</g>
								</svg>
							{/if}
							{#if reading}
								<span
									class="bg-card text-muted-foreground absolute top-1/2 left-1/2 -translate-1/2 rounded-md px-1.5 py-0.5"
									role="status">Reading…</span
								>
							{/if}
						</div>
						{#if steps.length > 0}
							<!-- The bar pointed at says its own range in the place of the axis's ends, which are not announced as it
							     is left. -->
							<div class="tabular-nums">
								<p class="text-foreground" role="status">
									{#if now !== null && steps[now]}{saysStep(steps[now])}{/if}
								</p>
								{#if now === null || !steps[now]}
									<p class="text-muted-foreground flex justify-between">
										<span>{value(steps[0]!.from)}</span><span>{value(last(steps.at(-1)!))}</span>
									</p>
								{/if}
							</div>
							<table class="sr-only">
								<caption>{column.label}</caption>
								<thead>
									<tr><th>Range</th><th>Selection</th><th>All points</th></tr>
								</thead>
								<tbody>
									{#each steps as step, i (i)}
										<tr>
											<th scope="row">{range(step)}</th>
											<td>{drawnNumber?.selected ? ofSelection(step, countedAll) : ''}</td>
											<td
												>{drawnNumber?.whole.cut.length === 0
													? `${step.all.toLocaleString()} (${percent(step.allShare)})`
													: percent(step.allShare)}</td
											>
										</tr>
									{/each}
								</tbody>
							</table>
						{/if}
						{#if notes.length > 0}
							<p class="text-muted-foreground">{notes.join(' ')}</p>
						{/if}
					{/if}
				</section>
			{/if}
			{#each cards as { name, title: called, groups, labelOf } (name)}
				{@const now = on(name)}
				{@const longest = Math.max(...groups.rows.flatMap((r) => [r.selectedShare, r.allShare]))}
				<section class="flex min-w-0 flex-col gap-2" aria-label={called}>
					<header class="flex h-6 items-center gap-2">
						<svelte:element this={title} class="text-foreground shrink-0 font-medium"
							>{called}</svelte:element
						>
						<p class="ml-auto truncate tabular-nums" role="status">
							{#if now !== null && groups.rows[now]}{says(groups.rows[now], exact)}{/if}
						</p>
					</header>
					<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
					<ul
						class="focus-visible:ring-ring flex flex-col rounded-xs outline-none focus-visible:ring-2"
						tabindex="0"
						aria-label="{called}, by its share of the selection"
						onkeydown={(e) => along(name, groups.rows.length, e)}
						onblur={() => leave(name)}
						onpointerleave={() => leave(name)}
					>
						{#each groups.rows as row, i (row.code)}
							{@const label = labelOf(row.code)}
							<li
								class={[
									'grid h-5 grid-cols-[minmax(0,2fr)_minmax(0,3fr)_2.5rem] items-center gap-2',
									now === i && 'bg-accent',
								]}
								onpointerenter={() => (at = { card: name, index: i })}
							>
								<span class={['truncate', row.code < 0 && 'text-muted-foreground']} title={label}
									>{label}</span
								>
								<span class="border-border relative h-3 border-l">
									<span
										class="bg-primary absolute inset-y-px left-0 min-w-0.5 rounded-r-2xs"
										style:width="{(row.selectedShare / longest) * 100}%"
									></span>
									<span
										class="bg-foreground ring-card absolute inset-y-0 w-0.5 -translate-x-1/2 ring-1"
										style:left="{(row.allShare / longest) * 100}%"
									></span>
								</span>
								<span class="text-right tabular-nums" aria-hidden="true"
									>{percent(row.selectedShare)}</span
								><span class="sr-only">{says(row, exact)}</span>
							</li>
						{/each}
					</ul>
					{#if groups.rest.groups > 0 || groups.none.groups > 0}
						<p class="text-muted-foreground">
							{#if groups.rest.groups > 0}{groupsWords(groups.rest.groups)}: {percent(groups.rest.selectedShare)} of the selection, {percent(groups.rest.allShare)} of all points.{/if}
							{#if groups.none.groups > 0}None selected from {groupsWords(groups.none.groups)}, {percent(groups.none.allShare)} of all points.{/if}
						</p>
					{/if}
				</section>
			{/each}
		</div>
	{/if}
</div>
