<script lang="ts">
	/** The whole of what is known of one listed read: each fact under its name, in words. */
	import { StatusMark } from '@ui-kit/core/status-mark';
	import { counted } from '#lib/words.ts';
	import { readTime } from '#lib/dock/panel-footer.ts';
	import { againText, bytesText, partsText, type Listed } from './list.ts';

	let { item }: { item: Listed } = $props();

	const read = $derived(item.reads[0]!);
	const received = $derived(item.reads.reduce((sum, r) => sum + (r.received ?? 0), 0));
	const door = $derived(read.summary?.door ?? read.path);
	const cost = $derived(
		item.original === null
			? ''
			: ` Reading it took ${readTime(item.original.ms)}${
					item.original.bytes === null ? '' : ` and ${bytesText(item.original.bytes)}`
				}.`,
	);
	const source = $derived(
		item.state !== 'answered' || !item.said
			? null
			: item.from === 'kept'
				? `What the service keeps of earlier answers; nothing was read now.${cost}`
				: item.from === 'browser'
					? `The copy this browser held, unchanged since.${cost}`
					: 'Its tables, read for this request.',
	);
	const bytes = $derived(
		!item.said || item.from !== 'read'
			? null
			: item.bytes === null
				? 'Not known: part of it was read in a way Lance gives no count for (an index, single rows, or a media file).'
				: bytesText(item.bytes),
	);
	const time = $derived.by(() => {
		if (item.ms === null) return null;
		if (item.serviceMs === null || item.serviceMs === 0) return readTime(item.ms);
		return `${readTime(item.ms)}, of which the service took ${readTime(item.serviceMs)}`;
	});
	const facts = $derived(
		[
			{ name: 'Asked', text: item.asked },
			{
				name: 'Columns',
				text:
					item.columns.length === 0
						? null
						: `${item.columns.join(', ')}${item.moreColumns > 0 ? ` and ${item.moreColumns.toLocaleString()} more` : ''}`,
			},
			{ name: 'Rows', text: item.rows === null ? null : counted(item.rows, 'row') },
			{ name: 'Fetched', text: bytes },
			{ name: 'Answer', text: received > 0 ? `${bytesText(received)} sent to the page` : null },
			{ name: 'Time', text: time },
			{ name: 'Sent', text: againText(item) },
			{ name: 'Source', text: source },
			{ name: 'Made of', text: partsText(item) },
		].filter((fact) => fact.text !== null),
	);
</script>

<dl
	class="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-4 gap-y-1.5 py-2.5 pr-4 pl-14 text-xs"
	data-testid="read-detail"
>
	{#if item.state === 'failed'}
		<dt class="text-muted-foreground">Failed</dt>
		<dd class="text-destructive-ink">
			{item.why ?? 'The service gave no reason.'}{read.status ? ` (${read.status})` : ''}
		</dd>
	{/if}
	{#each item.cut as { bound, value } (`${bound} ${value}`)}
		<dt class="text-muted-foreground">Cut</dt>
		<dd class="flex items-center gap-1.5">
			<StatusMark tone="warning" size="sm" />{bound}, {value}
		</dd>
	{/each}
	{#each facts as { name, text } (name)}
		<dt class="text-muted-foreground">{name}</dt>
		<dd class="[overflow-wrap:anywhere]">{text}</dd>
	{/each}
	{#if item.tables.length > 0}
		<dt class="text-muted-foreground">{item.tables.length === 1 ? 'Table' : 'Tables'}</dt>
		<dd>
			<ul class="flex flex-col gap-0.5">
				{#each item.tables as { table, version } (`${table}@${version}`)}
					<li class="[overflow-wrap:anywhere]">
						<span class="font-mono text-xs">{table}</span>
						<span class="text-muted-foreground">version {version}</span>
					</li>
				{/each}
				{#if item.moreTables > 0}
					<li class="text-muted-foreground">and {counted(item.moreTables, 'more table')}</li>
				{/if}
			</ul>
		</dd>
	{/if}
	<dt class="text-muted-foreground">Door</dt>
	<dd class="font-mono text-xs [overflow-wrap:anywhere]">
		{read.method}
		{door}
		<span class="text-muted-foreground font-sans text-xs">of the {read.service} service</span>
	</dd>
</dl>
