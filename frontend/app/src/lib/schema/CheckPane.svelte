<script lang="ts">
	/**
	 * What a check of the dataset's keys and references found, beside the tables it is about: each table's key and each
	 * reference with its faults, a fault opening the rows it counts, and what was read in part or not at all said with it
	 * (`findings.ts`), then what is as it should be, a line each. It says when it was made and at which versions, and that it is of an older reading once the page has
	 * moved on. A check runs only when a person asks for it here, and may be stopped.
	 */
	import { Check, CircleSlash, KeyRound, Link2, ShieldAlert, X } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { Spinner } from '@ui-kit/core/spinner';
	import type { DatasetSchema, Finding } from '#lib/api/datasets.api.ts';
	import type { RowFilter } from '#lib/api/row-filters.ts';
	import { formatDateTime } from '#lib/dates.ts';
	import { counted } from '#lib/dock/panel-footer.ts';
	import { checking } from './check.svelte.ts';
	import {
		exampleFilters,
		faultsOf,
		findingName,
		isSound,
		namesNone,
		readText,
		reportText,
		soundText,
	} from './findings.ts';

	let {
		schema,
		onrows,
	}: {
		schema: DatasetSchema;
		/** Open the rows of a table a filter lists. */
		onrows: (table: string, filters: RowFilter[]) => void;
	} = $props();

	const uid = $props.id();
	const report = $derived(checking.report(schema.id));
	const running = $derived(checking.running(schema.id));
	const failure = $derived(checking.failure(schema.id));
	const outdated = $derived(checking.outdated(schema));
	const sound = $derived((report?.findings ?? []).filter(isSound));
	const tables = $derived.by((): [string, Finding[]][] => {
		const by = new Map<string, Finding[]>();
		for (const finding of (report?.findings ?? []).filter((f) => !isSound(f)))
			by.set(finding.table, [...(by.get(finding.table) ?? []), finding]);
		return [...by];
	});
	const versions = $derived(
		Object.entries(report?.tables ?? {})
			.map(([name, at]) => `${name} v${at.version}`)
			.join(', '),
	);
</script>

{#snippet rowsLink(finding: Finding, filters: RowFilter[], text: string, name: string)}
	<button
		type="button"
		class="text-primary focus-visible:ring-ring min-w-0 text-left [overflow-wrap:anywhere] outline-none hover:underline focus-visible:ring-2"
		aria-label="Show the rows of {finding.table}: {name}"
		onclick={() => onrows(finding.table, filters)}>{text}</button
	>
{/snippet}

<section
	aria-label="Check"
	class="bg-card border-border flex h-full w-80 shrink-0 flex-col border-l @max-[44rem]:w-64 @max-[36rem]:w-full @max-[36rem]:border-l-0"
>
	<header class="border-border flex flex-col gap-1.5 border-b px-3 py-2.5 text-xs">
		<div class="flex h-6 items-center gap-2">
			<h3 class="text-foreground flex-1 text-sm">Check</h3>
			<Button
				variant="ghost"
				size="icon-xs"
				aria-label="Close the check"
				onclick={() => checking.show(schema.id, false)}><X /></Button
			>
		</div>
		{#if running}
			<div class="flex items-center gap-2">
				<Spinner
					size="sm"
					label="Reading the keys and references…"
					showLabel
					class="flex-1 text-xs"
				/>
				<Button variant="secondary" size="xs" onclick={() => checking.stop()}>Stop</Button>
			</div>
		{:else}
			{#if failure}
				<p class="text-destructive leading-relaxed" role="alert">
					It could not be checked: {failure}
				</p>
			{:else if report && report.findings.length > 0}
				<p class="text-foreground" role="status" data-testid="check-summary">
					{reportText(report)}
				</p>
				<p class="text-muted-foreground" title={versions}>
					{formatDateTime(report.made_at)}, at the versions the page read
				</p>
				{#if outdated}
					<p class="text-foreground leading-relaxed" data-testid="check-outdated">
						{outdated} Check again to see it as it is.
					</p>
				{/if}
			{:else if report}
				<p class="text-muted-foreground leading-relaxed" role="status">
					There is no key and no reference to check: {report.suggested
						? 'nothing describes this dataset, and its tables suggest none.'
						: 'the description names none.'}
				</p>
			{/if}
			<Button
				variant="secondary"
				size="xs"
				class="self-start"
				onclick={() => void checking.run(schema)}
				>{report || failure ? 'Check again' : 'Check'}</Button
			>
		{/if}
	</header>

	<div class={['min-h-0 flex-1 overflow-y-auto', (running || outdated) && 'opacity-60']}>
		{#each tables as [table, findings] (table)}
			<h4
				class="bg-muted text-muted-foreground border-border sticky top-0 z-10 border-b px-3 py-1.5 font-mono text-[11px]"
			>
				{table}
			</h4>
			<ul aria-label="Checked in {table}">
				{#each findings as finding (findingName(finding))}
					{@const faults = faultsOf(finding)}
					{@const part = readText(finding)}
					{@const Icon = finding.kind === 'key' ? KeyRound : Link2}
					<li
						class="border-border flex flex-col gap-1 border-b px-3 py-2 text-xs"
						data-finding={findingName(finding)}
						data-faults={faults.length}
					>
						<div class="flex items-start gap-2">
							<Icon class="text-muted-foreground mt-0.5 size-3 shrink-0" aria-hidden="true" />
							<span
								class="text-foreground min-w-0 flex-1 font-mono text-[11px] [overflow-wrap:anywhere]"
								><span class="sr-only">{finding.kind === 'key' ? 'Key ' : 'Reference '}</span>{findingName(
									finding,
								)}</span
							>
							{#if finding.unchecked}
								<CircleSlash
									class="text-muted-foreground mt-0.5 size-3 shrink-0"
									aria-hidden="true"
								/>
							{:else if faults.length > 0}
								<ShieldAlert class="text-destructive mt-0.5 size-3 shrink-0" aria-hidden="true" />
							{:else}
								<Check class="text-muted-foreground mt-0.5 size-3 shrink-0" aria-hidden="true" />
							{/if}
						</div>
						<div class="flex flex-col gap-1 pl-5 leading-relaxed">
							{#each faults as fault (fault.text)}
								{#if fault.filters}
									{@render rowsLink(finding, fault.filters, fault.text, fault.text)}
								{:else}
									<p class="text-foreground">{fault.text}</p>
								{/if}
							{/each}
							{#if finding.examples.length > 0}
								<ul
									aria-label={finding.kind === 'key'
										? 'Keys held by more than one row'
										: 'Values that are not there'}
									class="flex flex-col gap-0.5"
								>
									{#each finding.examples as { values, rows } (JSON.stringify(values))}
										{@const shown = Object.values(values).join(' · ')}
										<li class="flex items-baseline gap-2 font-mono text-[11px]">
											{@render rowsLink(finding, exampleFilters(values), shown, shown)}
											<span class="text-muted-foreground ml-auto shrink-0 font-sans"
												>{counted(rows, 'row')}</span
											>
										</li>
									{/each}
								</ul>
								{#if finding.keys !== null && finding.keys > finding.examples.length}
									<p class="text-muted-foreground">
										and {(finding.keys - finding.examples.length).toLocaleString()} more
									</p>
								{/if}
							{/if}
							{#if finding.unchecked}
								<p class="text-foreground">Not checked: {finding.unchecked}.</p>
							{:else if faults.length === 0}
								<p class="text-muted-foreground">{soundText(finding)}</p>
							{/if}
							{#each namesNone(finding) as none (none.text)}
								{@render rowsLink(finding, none.filters, none.text, none.text)}
							{/each}
							{#if part}<p class="text-muted-foreground">{part}.</p>{/if}
						</div>
					</li>
				{/each}
			</ul>
		{/each}
		{#if sound.length > 0}
			<h4
				id="{uid}-sound"
				class="bg-muted text-muted-foreground border-border sticky top-0 z-10 border-b px-3 py-1.5 text-[11px]"
			>
				No fault found
			</h4>
			<ul aria-labelledby="{uid}-sound" class="flex flex-col gap-1.5 px-3 py-2">
				{#each sound as finding (`${finding.table}.${findingName(finding)}`)}
					{@const Icon = finding.kind === 'key' ? KeyRound : Link2}
					<li class="flex items-start gap-2 font-mono text-[11px]">
						<Icon class="text-muted-foreground mt-0.5 size-3 shrink-0" aria-hidden="true" />
						<span class="text-muted-foreground min-w-0 flex-1 [overflow-wrap:anywhere]"
							><span class="sr-only">{finding.kind === 'key' ? 'Key ' : 'Reference '}</span><span class="text-foreground">{finding.table}</span>
							{findingName(finding)}</span
						>
						<Check class="text-muted-foreground mt-0.5 size-3 shrink-0" aria-hidden="true" />
					</li>
				{/each}
			</ul>
		{/if}
	</div>
</section>
