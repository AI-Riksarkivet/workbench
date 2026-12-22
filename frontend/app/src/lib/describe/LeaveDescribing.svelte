<script lang="ts">
	/**
	 * Leaving a dataset's page with answers to its description unsaved: asked first, by the browser itself where the tab
	 * is closed or reloaded. The page's own address, which follows what it shows, is not leaving.
	 */
	import { beforeNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import * as AlertDialog from '@ui-kit/core/alert-dialog';
	import { buttonVariants } from '@ui-kit/core/button';
	import { describing } from './describe.svelte.ts';

	let { dataset }: { dataset: string } = $props();

	let to = $state.raw<URL | null>(null);
	let asked = $state(false);
	let stay = $state<HTMLElement | null>(null);

	beforeNavigate((navigation) => {
		if (navigation.to?.url.pathname === page.url.pathname) return;
		if (!describing.isEditing(dataset)) return;
		if (!describing.unsaved) {
			if (navigation.type !== 'leave') describing.stop();
			return;
		}
		navigation.cancel();
		if (navigation.type === 'leave' || !navigation.to) return;
		to = navigation.to.url;
		asked = true;
	});

	async function leave(): Promise<void> {
		asked = false;
		describing.stop();
		if (to === null) return;
		try {
			// oxlint-disable-next-line svelte/no-navigation-without-resolve -- the destination of a navigation already under way
			await goto(to);
		} catch {
			// SvelteKit rejects a `goto` another navigation overtook: that later one is where the person is going.
		}
	}
</script>

<AlertDialog.Root bind:open={asked}>
	<AlertDialog.Content
		onOpenAutoFocus={(event) => {
			// The careful answer is the one the focus starts on.
			event.preventDefault();
			stay?.focus();
		}}
	>
		<AlertDialog.Title>Leave without saving the description?</AlertDialog.Title>
		<AlertDialog.Description>
			What you answered since you started is lost when you leave this dataset.
		</AlertDialog.Description>
		<div class="flex justify-end gap-2">
			<AlertDialog.Cancel bind:ref={stay}>Keep editing</AlertDialog.Cancel>
			<AlertDialog.Action
				class={buttonVariants({ variant: 'destructive' })}
				onclick={() => void leave()}>Leave</AlertDialog.Action
			>
		</div>
	</AlertDialog.Content>
</AlertDialog.Root>
