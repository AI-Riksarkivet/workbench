<script lang="ts">
	// One button of the canvas's bar: an icon, and on hover or focus its name, its key and, where there is more to say, a
	// line of it. Pressed is a tool in hand or a switch that is on.
	import type { Snippet } from 'svelte';
	import { mergeProps } from 'bits-ui';
	import { Button, type ButtonProps } from '@ui-kit/core/button';
	import { Kbd } from '@ui-kit/core/kbd';
	import * as Tooltip from '@ui-kit/core/tooltip';

	let {
		label,
		key = null,
		hint = null,
		chosen = false,
		children,
		...rest
	}: Omit<ButtonProps, 'children' | 'aria-label' | 'title' | 'variant' | 'size'> & {
		/** Its name, whole. */
		label: string;
		/** The key that does the same, as it is printed on a keyboard. */
		key?: string | null;
		/** What more there is to say of it now. */
		hint?: string | null;
		/** The tool in hand: the bar's one filled button. */
		chosen?: boolean;
		children: Snippet;
	} = $props();

	/** Its own attributes with the tooltip's, each handler of both kept. */
	const withTooltip = (props: Record<string, unknown>): ButtonProps => mergeProps(rest, props);
</script>

<Tooltip.Root>
	<Tooltip.Trigger>
		{#snippet child({ props })}
			<Button
				{...withTooltip(props)}
				variant={chosen ? 'default' : 'ghost'}
				size="icon-sm"
				aria-label={label}>{@render children()}</Button
			>
		{/snippet}
	</Tooltip.Trigger>
	<Tooltip.Content side="bottom">
		<span
			>{label}{#if hint}<span class="opacity-70">{` · ${hint}`}</span>{/if}</span
		>
		{#if key}<Kbd>{key}</Kbd>{/if}
	</Tooltip.Content>
</Tooltip.Root>
