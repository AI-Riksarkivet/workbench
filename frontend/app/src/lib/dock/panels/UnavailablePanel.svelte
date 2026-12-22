<script lang="ts">
	/**
	 * A panel open on a dataset that cannot feed it: a saved layout or a view that names it, or a link. It
	 * says why, in the words the "open a panel" menu shows beside it (`pane-capabilities`'s `panelGates`),
	 * and fetches nothing. On a stamped dataset, of a view a plain table can set up, it also says that a set-up from picked columns is no way
	 * round it: set-ups apply to a table with no workbench descriptor.
	 */
	import { CircleSlash } from '@lucide/svelte';
	import * as Empty from '@ui-kit/core/empty';

	let {
		title,
		reason,
		plain = false,
		setUp = true,
	}: {
		title: string;
		reason: string;
		plain?: boolean;
		/** Whether the panel is one a plain table's columns can be set up to feed. */
		setUp?: boolean;
	} = $props();
	const id = $props.id();
</script>

<section class="flex h-full" aria-labelledby="unavailable-{id}">
	<Empty.Root size="sm">
		<Empty.Header>
			<Empty.Media variant="icon"><CircleSlash /></Empty.Media>
			<Empty.Title><h2 id="unavailable-{id}">No {title.toLowerCase()} here</h2></Empty.Title>
			<Empty.Description>
				{title} is not available: {reason}. Close this panel, or open a dataset that declares it.
			</Empty.Description>
			{#if !plain && setUp}
				<Empty.Description>
					Setting it up from picked columns applies to a table with no workbench descriptor; this
					dataset has one, which declares what it draws.
				</Empty.Description>
			{/if}
		</Empty.Header>
	</Empty.Root>
</section>
