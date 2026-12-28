<script lang="ts">
	/** What the next page is, said over this one once opening it has taken a second: a page is shown when what it reads
	 *  has answered, and until then the one before it stands as it was. */
	import { onMount } from 'svelte';
	import { Spinner } from '@ui-kit/core/spinner';

	let { what }: { what: string } = $props();

	let late = $state(false);
	onMount(() => {
		const timer = setTimeout(() => (late = true), 1000);
		return () => clearTimeout(timer);
	});
</script>

{#if late}
	<div class="pointer-events-none fixed inset-x-0 top-14 z-50 flex justify-center">
		<Spinner
			showLabel
			size="sm"
			label="Opening {what}…"
			class="over-canvas gap-1 px-2 py-1 text-xs"
		/>
	</div>
{/if}
