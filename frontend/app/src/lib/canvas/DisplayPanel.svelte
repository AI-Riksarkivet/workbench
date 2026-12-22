<script lang="ts">
	// How the item is drawn for this reader's eyes only: the labels (the parts a shape is drawn in, their names, and each
	// kind of shape), kept in their browser for every item (`label-look.svelte.ts`), and the picture under them, for as long
	// as the page is open. None of it is saved with the annotations.
	import { Button } from '@ui-kit/core/button';
	import { Slider } from '@ui-kit/core/slider';
	import { cn } from '@ui-kit/core/utils';
	import { shapeTypeLabel } from '@workbench/labeling/shape-types';
	import EyeButton from './EyeButton.svelte';
	import { KINDS, labelLook, type PartName } from './label-look.svelte.ts';
	import type { AnnotatorController } from './controller.svelte.ts';

	let { controller }: { controller: AnnotatorController } = $props();

	const look = $derived(labelLook.look);
	const held = $derived(new Set(controller.rows.map((r) => r.shape)));
	/** Whether the picture may show shapes of kind `shape`: the item holds one, or a class may be drawn as one. */
	const offers = (shape: string): boolean =>
		held.has(shape) ||
		controller.allowedTools === null ||
		controller.allowedShapeTypes.includes(shape);

	const PARTS: { part: PartName; name: string; title: string }[] = [
		{ part: 'fill', name: 'Fill', title: 'The inside of rectangles and polygons' },
		{ part: 'outline', name: 'Outline', title: 'Outlines, lines and points' },
		{ part: 'masks', name: 'Masks', title: 'Painted masks' },
	];
	const parts = $derived(PARTS.filter(({ part }) => part !== 'masks' || offers('mask')));
	const kinds = $derived(
		KINDS.filter(offers).map((kind) => ({ kind, name: `${shapeTypeLabel(kind)}s` })),
	);

	const ADJUSTMENTS = [
		['brightness', 'Brightness'],
		['contrast', 'Contrast'],
		['saturation', 'Saturation'],
	] as const;
</script>

{#snippet heading(name: string, changed: boolean, reset: () => void)}
	<div class="flex items-center justify-between">
		<h3 class="text-sm">{name}</h3>
		<Button
			variant="ghost"
			size="xs"
			class="-mr-2"
			aria-label="Reset {name.toLowerCase()}"
			disabled={!changed}
			onclick={reset}
		>
			Reset
		</Button>
	</div>
{/snippet}

<div class="flex flex-col gap-1">
	{@render heading('Labels', labelLook.changed, () => labelLook.reset())}
	{#each parts as { part, name, title } (part)}
		{@const { shown, opacity } = look[part]}
		{@const percent = Math.round(opacity * 100)}
		<div class="flex min-h-6 items-center gap-1.5" {title}>
			<EyeButton
				what={name.toLowerCase()}
				{shown}
				onclick={() => labelLook.setPart(part, { shown: !shown })}
			/>
			<span class={cn('w-14 shrink-0 text-xs', !shown && 'text-muted-foreground line-through')}>
				{name}
			</span>
			<!-- Moved while its part is hidden, it shows it again: what it sets is then seen. -->
			<Slider
				class="flex-1"
				aria-label="{name} opacity"
				aria-valuetext="{percent}%"
				min={1}
				max={100}
				bind:value={
					() => percent, (next) => labelLook.setPart(part, { shown: true, opacity: next / 100 })
				}
			/>
			<span class="text-muted-foreground w-9 shrink-0 text-right text-xs tabular-nums">
				{percent}%
			</span>
		</div>
	{/each}
	<div class="grid grid-cols-2 gap-x-2 gap-y-1">
		{#each kinds as { kind, name } (kind)}
			{@const shown = !look.without.includes(kind)}
			<EyeButton
				what={name.toLowerCase()}
				word={name}
				{shown}
				onclick={() => labelLook.setKind(kind, !shown)}
			/>
		{/each}
		{#if !controller.trackMode}
			<!-- A film's shapes carry no names over them. -->
			<EyeButton
				what="names"
				word="Names"
				shown={look.names}
				onclick={() => labelLook.setNames(!look.names)}
			/>
		{/if}
	</div>
</div>

<div class="border-border mt-2 flex flex-col gap-1 border-t pt-2">
	{@render heading('Picture', controller.imageAdjusted, () => controller.resetImageAdjust())}
	{#each ADJUSTMENTS as [key, label] (key)}
		<div class="flex min-h-6 items-center gap-1.5">
			<span class="w-21.5 shrink-0 pl-1.5 text-xs">{label}</span>
			<Slider
				class="flex-1"
				min={0.2}
				max={2}
				step={0.05}
				value={controller.imageAdjust[key]}
				aria-label={label}
				onValueChange={(value) => controller.setImageAdjust({ [key]: value })}
			/>
			<span class="text-muted-foreground w-9 shrink-0 text-right text-xs tabular-nums">
				{controller.imageAdjust[key].toFixed(2)}
			</span>
		</div>
	{/each}
</div>
