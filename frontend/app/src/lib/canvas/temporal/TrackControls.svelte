<script lang="ts">
	// One track's own controls at the playhead, the same in the annotation list and the inspector: a keyframe here,
	// outside the picture here (or back in), hide it from the picture, lock it against edits. Each acts on this track,
	// whichever is selected; a key of the time canvas (`time-keys.ts`) acts on the selected one.
	import { Diamond, Eye, EyeOff, LogIn, LogOut, Lock, LockOpen } from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import { cn } from '@ui-kit/core/utils';
	import type { AnnotatorController } from '../controller.svelte.ts';
	import { boxAt } from '@workbench/image';
	import type { Track } from '#lib/labels/tracks.ts';

	let {
		controller,
		track,
		class: className,
	}: { controller: AnnotatorController; track: Track; class?: string } = $props();

	const out = $derived(boxAt(track, controller.timeCursor) === null);
	const hidden = $derived(controller.hiddenTracks.has(track.group));
	const locked = $derived(controller.lockedTracks.has(track.group));
	const editable = $derived(controller.canEditTime && !locked);
	const name = $derived(controller.trackName(track.group));
</script>

<div
	class={cn('flex items-center gap-0.5', className)}
	role="group"
	aria-label={`${name}: controls`}
	data-testid="track-controls"
>
	<Button
		variant="ghost"
		size="icon-xs"
		aria-label={`Keyframe ${name} here`}
		title={controller.heldHint ?? 'Pin its box at this frame, as a keyframe'}
		disabled={!editable || out}
		onclick={() => controller.keyframeHere(track.group)}><Diamond class="size-3.5" /></Button
	>
	<Button
		variant={out ? 'secondary' : 'ghost'}
		size="icon-xs"
		aria-label={out ? `${name} back in the picture here` : `${name} outside the picture here`}
		aria-pressed={out}
		title={controller.heldHint ??
			(out ? 'Outside the picture here: bring it back in' : 'It leaves the picture here')}
		disabled={!editable}
		onclick={() => controller.toggleOutside(track.group)}
		>{#if out}<LogIn class="size-3.5" />{:else}<LogOut class="size-3.5" />{/if}</Button
	>
	<Button
		variant={hidden ? 'secondary' : 'ghost'}
		size="icon-xs"
		aria-label={hidden ? `Show ${name}` : `Hide ${name}`}
		aria-pressed={hidden}
		title={hidden ? 'Hidden from the picture: show it' : 'Hide it from the picture'}
		onclick={() => controller.toggleTrackHidden(track.group)}
		>{#if hidden}<EyeOff class="size-3.5" />{:else}<Eye class="size-3.5" />{/if}</Button
	>
	<Button
		variant={locked ? 'secondary' : 'ghost'}
		size="icon-xs"
		aria-label={locked ? `Unlock ${name}` : `Lock ${name}`}
		aria-pressed={locked}
		title={controller.heldHint ??
			(locked ? 'Locked against edits: unlock it' : 'Lock it against edits')}
		disabled={!controller.editing}
		onclick={() => controller.toggleTrackLocked(track.group)}
		>{#if locked}<Lock class="size-3.5" />{:else}<LockOpen class="size-3.5" />{/if}</Button
	>
	{#if out}<span class="text-muted-foreground ml-1 text-xs">outside here</span>{/if}
</div>
