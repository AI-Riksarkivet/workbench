<script lang="ts">
	/** The way from a panel's own Help to the page's one sheet of keyboard shortcuts. `onopen` closes the Help. */
	import { Button } from '@ui-kit/core/button';
	import Keycaps from '@workbench/keys/Keycaps.svelte';
	import { EVERYWHERE, shortcuts } from './shortcuts.svelte.ts';

	let { onopen }: { onopen?: () => void } = $props();

	function show(): void {
		onopen?.();
		// The sheet is the page's: a popped-out panel's Help brings the page's window forward.
		window.focus();
		shortcuts.open = true;
	}
</script>

<Button variant="ghost" size="xs" class="-ml-2 gap-2" onclick={show}>
	All keyboard shortcuts <Keycaps shortcut={EVERYWHERE.sheet} />
</Button>
