<script lang="ts">
	// Items sent by key path, pasted one per line. A dataset's search results and atlas selection send theirs
	// with the explorer's send dialog (`#lib/explore/components/send-to-project-dialog.svelte`); this is the way in for keys
	// from anywhere else.
	import { Button } from '@ui-kit/core/button';
	import { Dialog } from '@ui-kit/core/dialog';
	import { Textarea } from '@ui-kit/core/textarea';
	import { toast } from '@ui-kit/core/toast';

	import { sendItems } from '#lib/api/projects.api.ts';
	import { toldSent } from '#lib/told.ts';

	let {
		projectId,
		open = $bindable(false),
		onsent,
	}: { projectId: string; open?: boolean; onsent: () => void } = $props();

	let keysText = $state('');
	let sending = $state(false);
	let error = $state('');

	const KEYS_PLACEHOLDER = 'a1b2c3…/0/17\na1b2c3…/0/18';

	async function send(): Promise<void> {
		const keys = keysText
			.split('\n')
			.map((k) => k.trim())
			.filter(Boolean);
		if (keys.length === 0 || sending) return;
		sending = true;
		error = '';
		const result = await sendItems({
			projectId,
			items: keys.map((key) => ({
				source: { kind: 'chunks', keys: [key] },
				media: { kind: 'image' },
			})),
		});
		sending = false;
		if (result.ok) {
			open = false;
			keysText = '';
			toast.success(toldSent(result.data.sent, result.data.already));
			onsent();
		} else {
			error = result.detail;
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-md">
		<Dialog.Title>Send items to this project</Dialog.Title>
		<Dialog.Description>
			One key a line, as a dataset names its items: the document, then the part of it. They are read
			from the default dataset, and each becomes an item of the project.
		</Dialog.Description>
		<form
			class="flex flex-col gap-3"
			onsubmit={(e) => {
				e.preventDefault();
				void send();
			}}
		>
			<Textarea
				bind:value={keysText}
				rows={6}
				class="font-mono text-xs"
				placeholder={KEYS_PLACEHOLDER}
				aria-label="Keys of the items"
			/>
			{#if error}
				<p class="text-destructive text-sm">{error}</p>
			{/if}
			<div class="flex justify-end gap-2">
				<Button type="button" variant="secondary" onclick={() => (open = false)}>Cancel</Button>
				<Button type="submit" disabled={sending || !keysText.trim()}>
					{sending ? 'Sending…' : 'Send items'}
				</Button>
			</div>
		</form>
	</Dialog.Content>
</Dialog.Root>
