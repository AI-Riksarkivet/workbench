<script lang="ts">
	/** Whether a topic treemap shows the rows no topic took: an entry of its panel's More. */
	import { Eye, EyeOff } from '@lucide/svelte';
	import { Button } from '@ui-kit/core';

	let { showNoise = $bindable() }: { showNoise: boolean } = $props();
</script>

<Button variant="ghost" size="xs" aria-pressed={showNoise} onclick={() => (showNoise = !showNoise)}>
	{#if showNoise}<EyeOff />{:else}<Eye />{/if}
	{showNoise ? 'Hide rows with no topic' : 'Show rows with no topic'}
</Button>
