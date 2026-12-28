<script lang="ts">
	/**
	 * A panel footer's one action where the panel lists or selects items: "Send n items to a project", n the count it
	 * sends, opening the send dialog with exactly those items. Disabled with its reason where the dataset cannot be sent
	 * (`sendGate`: its source is not marked annotatable, nothing describes its rows, or its items are texts its tables do
	 * not hold), while nothing is listed or selected (`empty`, what the reader does first), or while what it would send is still being read (`busy`), so the
	 * count it says and the items it sends are always the same rows. Where the footer is too narrow it says "Send n items"
	 * (its `short` step, `FitItem`), its whole name kept as its accessible name.
	 */
	import { who } from '#lib/shell/who.svelte.ts';
	import { page } from '$app/state';
	import { Inbox } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { GatedAction } from '@ui-kit/core/gated-action';
	import { sendLabel, sendShort } from '#lib/dock/panel-footer.ts';
	import SendToProjectDialog from '#lib/explore/components/send-to-project-dialog.svelte';
	import { sendGate, UNDESCRIBED } from '#lib/explore/pane-capabilities.ts';
	import type { SendSource } from '#lib/explore/send.ts';
	import { projectOf } from '#lib/project.ts';

	let {
		keys,
		names = new Map(),
		total,
		from,
		origin,
		empty = '',
		busy = null,
		refused = null,
	}: {
		/** The items' key paths, as the dialog sends them. */
		keys: string[];
		names?: ReadonlyMap<string, string>;
		/** How many items are listed or selected: the count the action says and the dialog checks `keys` against. */
		total: number;
		/** Where the items come from; null where the rows have no identity a task can name (a plain table). */
		from: SendSource | null;
		origin: 'search' | 'atlas' | 'graph' | 'query' | 'rows' | 'neighbours';
		/** Why there is nothing to send while nothing is listed or selected; a plain table's rows say `UNDESCRIBED`. */
		empty?: string;
		/** Why the items cannot be sent yet: what they are is still being read. */
		busy?: string | null;
		/** Why these items cannot be sent, where the panel knows a reason the dataset's gate does not. */
		refused?: string | null;
	} = $props();

	let open = $state(false);
	const why = $derived(
		refused ??
			sendGate(page.data.facts ?? null, from?.mediaKind === 'none') ??
			(from === null ? UNDESCRIBED : null) ??
			busy ??
			(total === 0 ? empty : null),
	);
	const counts = $derived(from === null || busy !== null ? 0 : total);
	const label = $derived(sendLabel(counts));
	const orgs = $derived((who.me?.orgs ?? []).map((o: { org: string }) => o.org));
</script>

<GatedAction allowed={why === null} action="Send to a project" reason={why ?? ''}>
	<Button variant="ghost" size="xs" aria-label={label} onclick={() => (open = true)}
		><Inbox /><span data-fit-long>{label}</span><span data-fit-short>{sendShort(counts)}</span
		></Button
	>
</GatedAction>

{#if from !== null}
	<SendToProjectDialog
		bind:open
		{keys}
		{names}
		{total}
		{from}
		{origin}
		{orgs}
		project={projectOf(page.url)}
	/>
{/if}
