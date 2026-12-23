<script lang="ts">
	/**
	 * What the status bar's tables open (`DatasetStatus.svelte`): each table with the version the page reads it at and any
	 * newer one, a table's row opening its history beside the list (`TableHistory.svelte`). On a page read as of a version
	 * it says what that means of every table: the moment, which of them no version fits, and what the description names
	 * that they lacked then.
	 */
	import { ChevronRight } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import type { DatasetFacts } from '#lib/api/datasets.api.ts';
	import { formatDateTime, formatMoment, formatTime } from '#lib/dates.ts';
	import type { Checked, LatestTables } from './newer-versions.svelte.ts';
	import { isNewer, isRemade, UNMATCHED } from './status.ts';
	import TableHistory from './TableHistory.svelte';

	let {
		facts,
		latest,
		checking,
		checked,
		oncheck,
		onclose,
	}: {
		facts: DatasetFacts;
		latest: LatestTables | null;
		checking: boolean;
		/** What the last check came to. */
		checked: Checked | null;
		oncheck: () => void;
		onclose: () => void;
	} = $props();

	const id = $props.id();
	const tables = $derived(Object.entries(facts.tables).sort(([a], [b]) => a.localeCompare(b)));
	const asOf = $derived(facts.as_of);
	/** The table whose history is open beside the list: at first the one the page is read as of. */
	// svelte-ignore state_referenced_locally
	let chosen = $state<string | null>(facts.as_of?.table ?? null);

	/** What the last check came to, where the list does not show it by a newer version. */
	const outcome = $derived.by((): string => {
		if (checking || checked === null) return '';
		if (checked.failed !== null) return `It could not be checked: ${checked.failed}`;
		const newer = tables.some(([name, info]) => {
			const now = latest?.[name];
			return now !== undefined && isNewer(now, info);
		});
		return newer ? '' : `No newer version, checked ${formatTime(checked.at)}`;
	});
</script>

<div class="flex max-h-[min(30rem,70vh)] min-h-0">
	<div class="flex w-96 shrink-0 flex-col gap-2 overflow-auto p-3">
		{#if asOf}
			<p>
				This page shows the dataset as it was on <span class="text-foreground"
					>{formatMoment(asOf.committed_at)}</span
				>, when version {asOf.version} of {asOf.table} was written: each table at the version it was at
				then.
			</p>
		{:else}
			<p>
				What this page shows stays as it is while you work. When a table is written again, the line
				at the foot of the page says so, and Refresh brings every panel to the newest version.
			</p>
		{/if}
		<ul class="-mx-3 flex flex-col" aria-label="Tables and versions">
			{#each tables as [name, info] (name)}
				{@const now = latest?.[name] ?? null}
				{@const why = asOf?.unmatched[name]}
				<li>
					<button
						type="button"
						aria-expanded={chosen === name}
						aria-controls="{id}-history"
						title="History of {name}"
						onclick={() => (chosen = chosen === name ? null : name)}
						class={[
							'focus-visible:ring-ring w-full px-3 py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset',
							chosen === name ? 'bg-secondary' : 'hover:bg-accent',
						]}
					>
						<span class="flex items-center justify-between gap-3">
							<span class="text-foreground min-w-0 truncate font-mono">{name}</span>
							<span class="flex shrink-0 items-center gap-1 tabular-nums">
								version {info.version}{#if now && isNewer(now, info)}, {isRemade(now, info)
										? `made again, now version ${now.version}`
										: `${asOf ? 'latest' : 'newer'} ${now.version}`}
									{`written ${formatDateTime(now.committed_at)}`}{/if}
								<ChevronRight class="size-3" aria-hidden="true" />
							</span>
						</span>
						{#if why}<span class="block">{UNMATCHED[why]}</span>{/if}
					</button>
				</li>
			{/each}
		</ul>
		{#if facts.lacks.length > 0}
			<div>
				<p>
					The dataset is described as it is now. Then, it lacked what the description names, and the
					panels that need it say so:
				</p>
				<ul class="text-foreground mt-1 list-disc pl-4">
					{#each facts.lacks as lack (lack)}<li>{lack}</li>{/each}
				</ul>
			</div>
		{/if}
		{#if !asOf}
			<div class="flex items-center gap-2">
				<!-- Unavailable while a check is in flight, never `disabled`, which would drop the focus out of the popover. -->
				<Button
					class="shrink-0 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
					size="xs"
					variant="secondary"
					aria-disabled={checking}
					onclick={oncheck}
					>{checking ? 'Checking for newer versions…' : 'Check for newer versions'}</Button
				>
				<span role="status" class={['min-w-0', checked?.failed != null && 'text-destructive']}
					>{outcome}</span
				>
			</div>
		{/if}
	</div>
	<div id="{id}-history" class="flex min-h-0" hidden={chosen === null}>
		{#if chosen !== null}
			<div class="border-border flex w-96 min-h-0 flex-col border-l">
				<h3
					class="border-border text-foreground flex h-9 shrink-0 items-center border-b px-3 text-sm"
				>
					<span class="truncate">History of {chosen}</span>
				</h3>
				{#key chosen}
					<TableHistory
						dataset={facts.id}
						table={chosen}
						reads={facts.tables[chosen] ?? null}
						onopen={onclose}
					/>
				{/key}
			</div>
		{/if}
	</div>
</div>
