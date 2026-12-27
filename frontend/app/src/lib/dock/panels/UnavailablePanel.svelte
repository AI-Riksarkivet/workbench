<script lang="ts">
	/**
	 * A panel open on a dataset that cannot feed it: a saved layout or a view that names it, or a link. It
	 * says why, in the words the "open a panel" menu shows beside it (`pane-capabilities`'s `panelGates`),
	 * and fetches nothing.
	 */
	import { CircleSlash } from '@lucide/svelte';
	import * as Empty from '@ui-kit/core/empty';
	import { inItsWindow } from '#lib/shell/popouts.svelte.ts';
	import { asSentence } from '#lib/words.ts';

	let { title, reason }: { title: string; reason: string } = $props();
	const id = $props.id();
</script>

<section class="flex h-full" aria-labelledby="unavailable-{id}" {@attach inItsWindow}>
	<Empty.Root size="sm">
		<Empty.Header>
			<Empty.Media variant="icon"><CircleSlash /></Empty.Media>
			<Empty.Title><h2 id="unavailable-{id}">No {title.toLowerCase()} here</h2></Empty.Title>
			<Empty.Description>{asSentence(reason)}</Empty.Description>
		</Empty.Header>
	</Empty.Root>
</section>
