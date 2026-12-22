<script lang="ts">
	// How many annotations a picture or a frame holds, or leaves out, in its corner: plain words over it that no press
	// lands on.
	let { text, 'data-testid': testid }: { text: string; 'data-testid': string } = $props();
</script>

<span
	class="bg-background/80 text-muted-foreground pointer-events-none absolute bottom-2 left-2 z-10 rounded-xs px-1.5 py-0.5 text-xs tabular-nums shadow-sm backdrop-blur"
	data-testid={testid}>{text}</span
>
