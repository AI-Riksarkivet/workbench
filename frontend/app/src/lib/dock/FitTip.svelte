<script lang="ts">
	/**
	 * The words a control's icon stands for, as the design system's tooltip on hover and on keyboard focus, while the
	 * `FitItem` holding it has given its words up (`icon`). `control` is drawn as the tooltip's trigger: spread the
	 * props it is handed onto the control. `off` draws the control alone where it says why it is refused in its own tooltip.
	 */
	import type { Snippet } from 'svelte';
	import * as Tooltip from '@ui-kit/core/tooltip';
	import { useItem } from './FitItem.svelte';

	let {
		tip,
		off = false,
		control,
	}: {
		tip: string;
		off?: boolean;
		control: Snippet<[Record<string, unknown>]>;
	} = $props();

	const item = useItem();
</script>

{#if off}
	<!-- No trigger at all: its props would overwrite the description the refusal gave the control (`GatedAction`). -->
	{@render control({})}
{:else}
	<Tooltip.Provider>
		<Tooltip.Root disabled={!item.iconic}>
			<Tooltip.Trigger>
				{#snippet child({ props })}
					{@render control(props)}
				{/snippet}
			</Tooltip.Trigger>
			<Tooltip.Content class="text-xs">{tip}</Tooltip.Content>
		</Tooltip.Root>
	</Tooltip.Provider>
{/if}
