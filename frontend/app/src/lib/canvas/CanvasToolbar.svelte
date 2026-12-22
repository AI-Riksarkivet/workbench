<script lang="ts">
	// The tool bar — the canvas's command surface. Fully controlled: it reads and writes the controller, never the
	// engine directly. Every control is a button reached by Tab with its focus ring, and each tool names its hotkey
	// (`aria-keyshortcuts`), so a tool is chosen from the keyboard either way.
	import {
		ArrowLeft,
		Keyboard,
		Eye,
		Pencil,
		Trash,
		Spline,
		Eraser,
		Undo2,
		Redo2,
		Save,
		SlidersHorizontal,
	} from '@lucide/svelte';
	import { Button } from '@ui-kit/core/button';
	import * as Popover from '@ui-kit/core/popover';
	import { Slider } from '@ui-kit/core/slider';
	import { cn } from '@ui-kit/core/utils';
	import { COMMITS_SHAPE } from '@workbench/labeling/shape-types';
	import { bandsOf, offeredTools } from './tool-defs.ts';
	import ToolButton from './ToolButton.svelte';
	import { pageActions } from '#lib/shell/page-actions.svelte.ts';
	import { EVERYWHERE, ariaKeys, keyText } from '#lib/shell/shortcuts.svelte.ts';
	import { ANNOTATION_KEYS, WORK_KEYS } from './canvas-keys.ts';
	import AssistPanel from './AssistPanel.svelte';
	import { TIME_LETTERS } from './temporal/time-keys.ts';
	import type { AnnotatorController } from './controller.svelte.ts';

	let {
		controller,
		exitHref,
		unreadable = false,
		onhelp,
		kind = null,
	}: {
		controller: AnnotatorController;
		/** The way back: the project's queue. */
		exitHref: string;
		/** The item's annotations could not be read: until then a canvas with no table is still loading. */
		unreadable?: boolean;
		/** Opens the sheet of keyboard shortcuts. */
		onhelp: () => void;
		/** What the item is, for the assist panel; null where no unit is labelled (no assist). */
		kind?: 'image' | 'audio' | 'video' | 'text' | null;
	} = $props();

	const editing = $derived(controller.readOnly === null);

	/** A tool's key, or null where the item has time and that letter is the time's (`time-keys.ts`). */
	function keyOf(key: string): string | null {
		return controller.timeKeys !== null && TIME_LETTERS.has(key.toLowerCase()) ? null : key;
	}

	/** What the rail's offer is made of, read off the controller. */
	const railOf = ({ canDraw, cvCapable, allowedTools }: AnnotatorController) => ({
		canDraw,
		cvCapable,
		allowedTools,
	});
	const visible = $derived(offeredTools(controller));

	/** The bar in BANDS: navigate · draw · assist, in reading order. Empty bands are dropped, so a separator never
	 *  stands beside nothing. */
	const bands = $derived(bandsOf(visible));
	// The command palette offers what the bar does: each tool the task permits, and the work's own acts.
	$effect(() =>
		pageActions.offer(() => [
			...(pictured ? offeredTools({ ...railOf(controller), canDraw: true }) : []).map((t) => ({
				key: `tool:${t.tool}`,
				title: `Tool: ${t.label}`,
				icon: t.icon,
				...(keyOf(t.key) === null ? {} : { shortcut: { press: [t.key], does: t.label } }),
				unavailable: t.drawing ? (controller.held ?? undefined) : undefined,
				run: () => controller.setTool(t.tool),
			})),
			{
				key: 'save',
				title: WORK_KEYS.save.does,
				icon: Save,
				shortcut: WORK_KEYS.save,
				unavailable: controller.canSave
					? undefined
					: (controller.readOnly ?? 'there is no unsaved edit'),
				run: () => void controller.save(),
			},
			{
				key: 'undo',
				title: WORK_KEYS.undo.does,
				icon: Undo2,
				shortcut: WORK_KEYS.undo,
				unavailable: controller.canUndo
					? undefined
					: (controller.readOnly ?? 'there is nothing to undo'),
				run: () => controller.undo(),
			},
			{
				key: 'redo',
				title: WORK_KEYS.redo.does,
				icon: Redo2,
				shortcut: WORK_KEYS.redo,
				unavailable: controller.canRedo
					? undefined
					: (controller.readOnly ?? 'there is nothing to redo'),
				run: () => controller.redo(),
			},
		]),
	);
	/** A text item has no picture: no drawing tool, adjustment or polygon applies to it. */
	const pictured = $derived(kind !== 'text');
	/** An item with time, where P goes to the previous region (`temporal/time-keys.ts`): converting has no key there. */
	const timed = $derived(kind === 'audio' || kind === 'video');
</script>

<!-- `overflow-x-auto` because a wide ontology can outrun a narrow canvas, and a bar that WRAPS moves the canvas down
     a row as tools appear. What marks the item is at the left (the tools, then the models), what is done to the marks
     and to the view at the right. -->
<div
	class="border-sidebar-border bg-sidebar flex h-11 w-full shrink-0 items-center gap-1 overflow-x-auto border-b px-2"
	role="toolbar"
	aria-label="Labeling tools"
	data-testid="annotator-toolbar"
>
	<ToolButton label="Back to the project's queue" href={exitHref}><ArrowLeft /></ToolButton>
	{@render line()}
	{#if editing}
		<ToolButton
			label="Edit mode"
			hint={controller.mode === 'edit' ? 'on: press to only look' : 'off: press to edit'}
			aria-pressed={controller.mode === 'edit'}
			onclick={() => controller.toggleMode()}
		>
			{#if controller.mode === 'edit'}<Pencil />{:else}<Eye />{/if}
		</ToolButton>
		{@render line()}
	{/if}

	{#each pictured ? bands : [] as band, i (band.group)}
		{#if i > 0}{@render line()}{/if}
		{#each band.tools as t (t.tool)}
			{@const Icon = t.icon}
			{@const cvLoading =
				t.cv === true && controller.activeTool === t.tool && !controller.cvReady.has(t.tool)}
			<ToolButton
				label={t.label}
				key={keyOf(t.key)}
				hint={cvLoading ? 'detecting corners…' : null}
				chosen={controller.activeTool === t.tool}
				aria-keyshortcuts={keyOf(t.key) ?? undefined}
				aria-pressed={controller.activeTool === t.tool}
				disabled={!controller.canDraw && COMMITS_SHAPE.has(t.tool)}
				data-cvready={t.cv ? controller.cvReady.has(t.tool) : undefined}
				data-snapped={t.tool === 'magnetic' ? controller.magneticSnapped : undefined}
				onclick={() => controller.setTool(t.tool)}
			>
				<Icon class={cvLoading ? 'animate-pulse' : ''} />
			</ToolButton>
		{/each}
	{/each}

	{#if controller.activeTool === 'brush'}
		<ToolButton
			label="Erase"
			hint="the brush takes away"
			aria-pressed={controller.brushOptions.erasing}
			onclick={() => controller.setBrushOptions({ erasing: !controller.brushOptions.erasing })}
		>
			<Eraser />
		</ToolButton>
		<div class="flex shrink-0 items-center gap-1.5 px-1" data-testid="brush-controls">
			<Slider
				class="w-24"
				min={4}
				max={80}
				step={2}
				value={controller.brushOptions.radius}
				aria-label="Brush size"
				onValueChange={(radius) => controller.setBrushOptions({ radius })}
			/>
			<span class="text-muted-foreground w-6 text-right text-xs tabular-nums">
				{controller.brushOptions.radius}
			</span>
		</div>
		<Button
			variant="ghost"
			size="sm"
			class="shrink-0 px-2"
			disabled={controller.brushOutputs.length < 2}
			title={controller.brushOutputs.length < 2
				? controller.brushOptions.output === 'mask'
					? 'Commits a raster mask: no class of this task takes a polygon'
					: 'Commits a traced polygon: no class of this task takes a mask'
				: controller.brushOptions.output === 'mask'
					? 'Commits a raster mask (click to commit a traced polygon instead)'
					: 'Commits a traced polygon (click to commit a raster mask instead)'}
			data-testid="brush-output"
			onclick={() =>
				controller.setBrushOptions({
					output: controller.brushOptions.output === 'mask' ? 'polygon' : 'mask',
				})}
		>
			{controller.brushOptions.output === 'mask' ? 'Mask' : 'Polygon'}
		</Button>
	{/if}

	{#if unreadable}
		<!-- Said where the tools are: the annotations could not be read, so nothing drawn here could be saved. -->
		<span
			class="text-destructive ml-2 shrink-0 text-xs"
			data-testid="canvas-readonly"
			title="The annotations for this item could not be read, so editing is disabled — saving would overwrite work that was never loaded."
		>
			read-only — annotations unavailable
		</span>
	{/if}

	{#if editing && kind !== null}
		{#if pictured}{@render line()}{/if}
		<AssistPanel {controller} {kind} />
	{/if}

	<div class="ml-auto flex items-center gap-1 pl-2">
		{#if editing}
			{#if pictured}
				<!-- Off by `aria-disabled` and not `disabled`, which would close the tooltip that says why; the press itself is
				     refused by the controller. -->
				<ToolButton
					label="Convert to polygon"
					hint={controller.unconvertible}
					key={timed ? null : keyText(ANNOTATION_KEYS.polygon)}
					aria-keyshortcuts={timed ? undefined : ariaKeys(ANNOTATION_KEYS.polygon)}
					aria-disabled={controller.unconvertible !== null}
					onclick={() => controller.convertToPolygon()}
				>
					<Spline />
				</ToolButton>
			{/if}
			<ToolButton
				label="Delete"
				hint="the selected annotation"
				key={keyText(ANNOTATION_KEYS.remove)}
				aria-keyshortcuts={ariaKeys(ANNOTATION_KEYS.remove)}
				disabled={controller.selectedIndex == null}
				onclick={() => controller.deleteSelected()}
			>
				<Trash />
			</ToolButton>
			{@render line()}
			<ToolButton
				label="Undo"
				key={keyText(WORK_KEYS.undo)}
				aria-keyshortcuts={ariaKeys(WORK_KEYS.undo)}
				disabled={!controller.canUndo}
				onclick={() => controller.undo()}
			>
				<Undo2 />
			</ToolButton>
			<ToolButton
				label="Redo"
				key={keyText(WORK_KEYS.redo)}
				aria-keyshortcuts={ariaKeys(WORK_KEYS.redo)}
				disabled={!controller.canRedo}
				onclick={() => controller.redo()}
			>
				<Redo2 />
			</ToolButton>
			<ToolButton
				label="Save"
				hint={controller.saveError}
				key={keyText(WORK_KEYS.save)}
				aria-keyshortcuts={ariaKeys(WORK_KEYS.save)}
				disabled={!controller.canSave}
				onclick={() => controller.save()}
			>
				<Save
					class={cn(
						controller.canSave && 'text-foreground',
						controller.saving && 'animate-pulse',
						controller.saveError && 'text-destructive',
					)}
				/>
			</ToolButton>
			{@render line()}
		{/if}
		<!-- Display-only adjustments for the page image: they theme the view, never the data. -->
		{#if pictured}
			<Popover.Root>
				<Popover.Trigger>
					{#snippet child({ props })}
						<ToolButton
							{...props}
							label="Image adjustments"
							hint={controller.imageAdjusted
								? 'on, for your eyes only: nothing of it is saved'
								: 'brightness, contrast, saturation'}
							aria-pressed={controller.imageAdjusted}
							data-testid="image-adjust-trigger"
						>
							<SlidersHorizontal />
						</ToolButton>
					{/snippet}
				</Popover.Trigger>
				<Popover.Content class="w-72 p-3" data-testid="image-adjust">
					<div class="flex flex-col gap-3">
						{#each [['brightness', 'Brightness'], ['contrast', 'Contrast'], ['saturation', 'Saturation']] as const as [key, label] (key)}
							<div class="flex items-center gap-2">
								<span class="text-muted-foreground w-20 shrink-0 text-xs">{label}</span>
								<Slider
									class="flex-1"
									min={0.2}
									max={2}
									step={0.05}
									value={controller.imageAdjust[key]}
									aria-label={label}
									onValueChange={(value) => controller.setImageAdjust({ [key]: value })}
								/>
								<span class="text-muted-foreground w-8 shrink-0 text-right text-xs tabular-nums">
									{controller.imageAdjust[key].toFixed(2)}
								</span>
							</div>
						{/each}
						<Button
							variant="ghost"
							size="sm"
							class="self-end"
							disabled={!controller.imageAdjusted}
							data-testid="image-adjust-reset"
							onclick={() => controller.resetImageAdjust()}
						>
							Reset
						</Button>
					</div>
				</Popover.Content>
			</Popover.Root>
		{/if}
		<ToolButton
			label="Keyboard shortcuts"
			key={keyText(EVERYWHERE.sheet)}
			aria-keyshortcuts={ariaKeys(EVERYWHERE.sheet)}
			onclick={onhelp}
		>
			<Keyboard />
		</ToolButton>
	</div>
</div>

{#snippet line()}
	<span class="bg-sidebar-border mx-1 h-5 w-px shrink-0" aria-hidden="true"></span>
{/snippet}
