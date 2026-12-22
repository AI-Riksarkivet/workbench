<script lang="ts">
	// An item's picture beside its name in a table or a list: small, whole, and asked for once its row nears the window.
	import { onceNear } from '#lib/in-view.ts';
	import MediaThumb from './MediaThumb.svelte';
	import { taskImageUrl } from './task-media.ts';
	import type { TaskDetail } from '#lib/api/projects.types.ts';

	let { task }: { task: TaskDetail } = $props();

	let near = $state(false);
</script>

<span
	class="block size-10 shrink-0 overflow-hidden rounded-xs"
	{@attach onceNear(() => (near = true))}
>
	<MediaThumb
		src={near ? taskImageUrl(task) : null}
		kind={task.media?.kind ?? 'image'}
		ratio="size-10"
		glyph="size-4"
	/>
</span>
