<script lang="ts">
	// What one class means, as its project's manager writes it: a sentence, and the item that shows it, named by the link
	// to it in its dataset as it is copied from the address bar. A link to anything else is said under the field and holds the
	// form it stands in back (the field's own validity), and the example stays the one last named.
	import { Input } from '@ui-kit/core/input';
	import { LONGEST } from '#lib/field-limits.ts';
	import { itemHref, itemOfLink, type NamedItem } from '#lib/item-link.ts';

	let {
		name,
		meaning = $bindable(),
		example = $bindable(),
		inherited = '',
	}: {
		/** The class, for the fields' names. */
		name: string;
		meaning: string;
		example: NamedItem | null;
		/** What it means while it says nothing itself: the class above it, and what that one means. */
		inherited?: string;
	} = $props();
	const uid = $props.id();

	/** The link as written, until it names an item: then as the workbench writes it. */
	let link = $derived(example ? location.origin + itemHref(example) : '');
	const wrong = $derived(link.trim() !== '' && itemOfLink(link, location.origin) === null);
	let field = $state<HTMLInputElement | null>(null);
	$effect(() =>
		field?.setCustomValidity(wrong ? 'Paste the address of an item opened in its dataset.' : ''),
	);

	function write(next: string): void {
		link = next;
		const named = itemOfLink(next, location.origin);
		if (named !== null || next.trim() === '') example = named;
	}
</script>

<div class="flex items-start gap-1.5">
	<Input
		size="sm"
		class="flex-[3]"
		bind:value={meaning}
		maxlength={LONGEST.meaning}
		aria-label="What {name || 'the class'} means"
		placeholder={inherited || 'What it means, and when to use it'}
		title={meaning === '' && inherited ? inherited : undefined}
	/>
	<div class="flex flex-[2] flex-col gap-1">
		<Input
			size="sm"
			bind:ref={field}
			bind:value={() => link, (next) => write(String(next))}
			aria-label="An example of {name || 'the class'}"
			aria-invalid={wrong || undefined}
			aria-describedby={wrong ? `${uid}-wrong` : undefined}
			placeholder="Link to an example"
		/>
		{#if wrong}
			<span id="{uid}-wrong" class="text-destructive text-xs"
				>Paste the address of an item opened in its dataset.</span
			>
		{/if}
	</div>
</div>
