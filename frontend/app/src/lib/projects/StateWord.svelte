<script lang="ts">
	// An item's state, said quietly: the mark in its tone and the word beside it, the same wherever an item stands.
	import { StatusMark } from '@ui-kit/core/status-mark';
	import { STATE_LABELS, STATE_TONES } from './presentation.ts';
	import type { TaskState } from '#lib/api/projects.types.ts';

	let { state, class: className = '' }: { state: TaskState; class?: string } = $props();
</script>

<span class={['inline-flex items-center gap-1.5 text-xs whitespace-nowrap', className]}>
	<StatusMark tone={STATE_TONES[state]} />{STATE_LABELS[state]}
</span>
