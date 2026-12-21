<script lang="ts">
	/** Whether a topic treemap shows its noise bucket (the rows no topic took): an entry of its panel's More. */
	import { Eye, EyeOff } from '@lucide/svelte';
	import { Button } from '@ui-kit/core';

	let { showNoise = $bindable() }: { showNoise: boolean } = $props();
</script>

<Button
	variant="ghost"
	size="xs"
	aria-pressed={showNoise}
	title={showNoise ? 'Hide the unclustered rows' : 'Show the unclustered rows'}
	onclick={() => (showNoise = !showNoise)}
>
	{#if showNoise}<EyeOff />{:else}<Eye />{/if}
	{showNoise ? 'Hide noise' : 'Show noise'}
</Button>
