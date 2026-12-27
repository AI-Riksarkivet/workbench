<script lang="ts">
	// What a map says over itself while there is no GPU device to draw it on, with a way to ask for one again.
	import { Button } from '@ui-kit/core/button';
	import type { DeviceRefusal } from './device-refusal.svelte.ts';

	let { refusal, onretry }: { refusal: DeviceRefusal; onretry: () => void } = $props();
</script>

{#if refusal.reason !== null}
	<div
		bind:this={refusal.said}
		class="bg-card absolute inset-0 z-30 grid place-items-center p-6 text-center text-sm"
		role="alert"
	>
		<div class="flex flex-col items-center gap-2">
			<p class="text-destructive">{refusal.reason}.</p>
			<Button variant="secondary" size="sm" onclick={onretry}>Try again</Button>
		</div>
	</div>
{/if}
