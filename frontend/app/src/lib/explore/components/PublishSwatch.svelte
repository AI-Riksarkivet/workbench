<script lang="ts">
	/** How a publish's labels are drawn, beside its name: filled, or as outlines, the way the second of two is. */
	let { outlined }: { outlined: boolean } = $props();
</script>

<span
	class={[
		'border-foreground size-2.5 shrink-0 rounded-2xs border',
		outlined ? 'border-dashed' : 'bg-foreground/40',
	]}
	role="img"
	aria-label={outlined ? 'Drawn as outlines' : 'Drawn filled'}
	title={outlined ? 'Drawn as outlines' : 'Drawn filled'}
></span>
