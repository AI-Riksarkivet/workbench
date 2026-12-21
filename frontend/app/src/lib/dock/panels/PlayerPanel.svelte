<script lang="ts">
	/**
	 * The item the reader opened, in the player: its media through a signed link, its transcript,
	 * timeline and speakers where the dataset declares them. Its toolbar is the viewer's own header (the item's
	 * title, its pages, fullscreen), which the same viewer carries wherever it is drawn. It has no footer: the header
	 * already names what is open, and the player reads its document whole, so no bound or sample is left to say.
	 */
	import PanelFrame from '#lib/dock/PanelFrame.svelte';
	import PlayerPane from '#lib/explore/components/player-pane.svelte';
	import { explore } from '#lib/explore/explore.svelte.ts';
</script>

<PanelFrame name="Player">
	<div class="bg-muted/30 h-full min-h-0">
		<PlayerPane hit={explore.active} query={explore.spec.q} />
	</div>
</PanelFrame>
