<script lang="ts">
	// An eye: open, it hides what it names on this reader's own canvas; closed, it shows it again.
	import { Eye, EyeOff } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { cn } from '@ui-kit/core/utils';

	let {
		what,
		shown,
		title = '',
		word = '',
		onclick,
	}: {
		/** What it hides, as its name says it after "Hide". */
		what: string;
		shown: boolean;
		/** What its tooltip says after "Hide", where that is more than what stands beside it. */
		title?: string;
		/** The word beside the eye, pressed with it; empty where what it names stands beside it already. */
		word?: string;
		onclick: () => void;
	} = $props();

	const act = $derived(shown ? 'Hide' : 'Show');
</script>

<Button
	variant="ghost"
	size={word ? 'xs' : 'icon-xs'}
	class={cn(word && 'justify-start gap-2.75 px-1')}
	title={title ? `${act} ${title}` : act}
	aria-label="{act} {what}"
	{onclick}
>
	{#if shown}<Eye class="size-3.5" />{:else}<EyeOff class="size-3.5" />{/if}
	{#if word}
		<span class={cn('font-normal', shown ? 'text-foreground' : 'line-through')}>{word}</span>
	{/if}
</Button>
