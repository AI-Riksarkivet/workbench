<script lang="ts">
	/** Draws only the points a map's filter finds, in place of dimming the rest; offered while a filter is on. */
	import { ScanEye } from '@lucide/svelte';
	import type { AtlasState } from '@workbench/atlas';
	import { Button } from '@ui-kit/core/button';
	import FitTip from '#lib/dock/FitTip.svelte';

	let { map }: { map: AtlasState } = $props();
</script>

<FitTip tip="Hide the points that do not match, in place of dimming them">
	{#snippet control(props)}
		<Button
			{...props}
			variant={map.only ? 'secondary' : 'ghost'}
			size="xs"
			aria-label="Only the matches"
			aria-pressed={map.only}
			onclick={() => (map.only = !map.only)}
		>
			<ScanEye /><span data-fit-word>Only the matches</span>
		</Button>
	{/snippet}
</FitTip>
