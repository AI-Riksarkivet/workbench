<script lang="ts">
	// Every class of a project whose classes stand under others: the list they are chosen from (`ClassList.svelte`), behind
	// one button beside the classes that have one of their own, where some have none.
	import { untrack } from 'svelte';
	import { ChevronDown } from '@lucide/svelte';
	import { Button, type ButtonProps } from '@ui-kit/core/button';
	import * as Popover from '@ui-kit/core/popover';
	import { ClassChoice } from './class-choice.svelte.ts';
	import ClassList from './ClassList.svelte';
	import type { ClassDef } from './classes.ts';

	let {
		classes,
		offered,
		colours,
		current = '',
		size = 'xs',
		disabled = false,
		foot,
		at,
		open = $bindable(false),
		onpick,
		onclose,
	}: {
		classes: readonly ClassDef[];
		/** Those that may be chosen here, in the project's order. */
		offered: readonly ClassDef[];
		colours: ReadonlyMap<string, string>;
		/** The class now chosen, whose branch the list opens on. */
		current?: string;
		size?: ButtonProps['size'];
		disabled?: boolean;
		foot?: string;
		/** What the list opens at in place of its button, where every class has one of its own and a key alone opens it. */
		at?: () => HTMLElement | undefined;
		open?: boolean;
		onpick: (name: string, beside: boolean) => void;
		/** Where the focus goes as it closes, in place of the button. */
		onclose?: () => void;
	} = $props();
</script>

<Popover.Root bind:open>
	{#if !at}
		<Popover.Trigger {disabled}>
			{#snippet child({ props })}
				<Button {...props} variant="outline" {size} data-testid="all-classes">
					All classes <ChevronDown class="size-3.5 opacity-60" />
				</Button>
			{/snippet}
		</Popover.Trigger>
	{/if}
	<!-- By where it is and not itself, so a press on it closes the list as a press anywhere outside does. -->
	<Popover.Content
		customAnchor={at
			? { getBoundingClientRect: () => at()?.getBoundingClientRect() ?? new DOMRect() }
			: null}
		align="start"
		class="overflow-hidden"
		aria-label="Pick a class"
		data-testid="class-menu"
		onCloseAutoFocus={(e) => {
			if (!onclose) return;
			e.preventDefault();
			onclose();
		}}
	>
		<!-- Made as the list opens, so it starts where the class now chosen stands, and once, so classes read again leave
		     what is typed. -->
		<ClassList
			choice={untrack(() => new ClassChoice(() => ({ classes, offered }), current))}
			{colours}
			{current}
			{foot}
			onpick={(name, beside) => {
				open = false;
				onpick(name, beside);
			}}
		/>
	</Popover.Content>
</Popover.Root>
