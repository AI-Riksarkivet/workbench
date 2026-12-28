<script lang="ts">
	// Single-annotation inspector/editor. Controlled: edits route through the controller
	// (canvas and overlay updated together).
	import {
		Check,
		X,
		RotateCcw,
		ChevronUp,
		ChevronDown,
		LinkHorizontal,
		LinkHorizontalOff,
	} from '@lucide/svelte';
	import { Badge } from '@ui-kit/core/badge';
	import { Checkbox } from '@ui-kit/core/checkbox';
	import { Chip } from '@ui-kit/core/chip';
	import { Button } from '@ui-kit/core/button';
	import { Input } from '@ui-kit/core/input';
	import { Kbd } from '@ui-kit/core/kbd';
	import { Select } from '@ui-kit/core/select';
	import { shapeTypeLabel } from '@workbench/labeling/shape-types';
	import { STATUS_MEANING, statusVariant, statusWord } from './statusStyle.ts';
	import { buttonsOf, isTree } from '#lib/labels/class-tree.ts';
	import ClassMenu from './ClassMenu.svelte';
	import { classTitle } from './classes.ts';
	import type { AnnotatorController } from './controller.svelte.ts';
	import { provenanceOf } from '#lib/labels/annotation-rows.ts';
	import TrackControls from './temporal/TrackControls.svelte';
	import { counted } from '#lib/words.ts';

	let { controller }: { controller: AnnotatorController } = $props();

	const row = $derived(controller.selected);
	/** The classes it may carry; where classes stand under others, all of them are in one list beside the first nine. */
	const offered = $derived(row ? controller.classesForRow(row.index) : []);
	/** The links touching THIS shape — the only place a relation is visible per-annotation. */
	const links = $derived(row ? controller.linksFor(row.id) : []);
	/** The link's other end from this shape, by its id. */
	const otherEnd = (l: { from_shape: string; to_shape: string }, id: string) =>
		l.from_shape === id ? l.to_shape : l.from_shape;
	/** Which end this shape sits at, so "answers → caption #2" reads the right way round, the other end named as the
	 *  list names a shape. */
	const endLabel = (l: { from_shape: string; to_shape: string }, id: string) =>
		`${l.from_shape === id ? '→' : '←'} ${controller.shapeName(otherEnd(l, id))}`;

	// ATTRIBUTES. The ontology's typed per-class fields (reading order, script, damaged, …), edited
	// HERE because an attribute belongs to one annotation the way its label does. Values are strings
	// on the wire — the submit validator parses int/bool/enum — so every control writes a string and
	// clearing writes '' (which drops the key). Rendered only when the row's CLASS declares any: an
	// attribute form on a class with none is a control that can produce nothing.
	/** While the canvas takes no edit the annotation's fields are shown, and none of its edit controls. */
	const readOnly = $derived(!controller.editing);
	const attrSpecs = $derived(row ? controller.attributesFor(row.label) : []);
	const attrValues = $derived(row ? controller.rowAttributes(row.index) : {});
	/** What the row holds that its class does not declare, which its submit refuses. */
	const undeclared = $derived(
		Object.entries(attrValues).filter(([name]) => !attrSpecs.some((s) => s.name === name)),
	);
	/** A model's row, kept or still proposed: it names the model, its version and its score. */
	const fromModel = $derived(row !== null && row.source.startsWith('model:'));
	/** The track the selection is a keyframe of, on a video: named, and its keyframes listed to go to. */
	const track = $derived(controller.selectedTrack);
</script>

{#if row}
	<div class="flex shrink-0 flex-col gap-3 p-3" data-testid="annotation-detail">
		<div class="flex items-center gap-2">
			<span class="min-w-0 truncate text-sm" data-testid="detail-name"
				>{#if track}{controller.trackName(track.group)} · track · {counted(track.keyframes.length, 'keyframe')}{:else}{row.shape
						? shapeTypeLabel(
								row.shape,
							)
						: 'Annotation'}
					{controller.queuePos.at > 0 ? `#${controller.queuePos.at}` : ''}{/if}</span
			>
			<Badge variant={statusVariant(row.status)} title={STATUS_MEANING}
				>{statusWord(row.status)}</Badge
			>
			{#if row.status === 'rejected'}
				<span class="text-muted-foreground text-xs" data-testid="not-published">not published</span>
			{/if}
			<div class="text-muted-foreground ml-auto flex shrink-0 items-center gap-0.5 text-xs">
				<span class="mr-1 tabular-nums" title="Its place in the review queue"
					>{controller.queuePos.at} / {controller.queuePos.of}<span class="sr-only">
						in queue</span
					></span
				>
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label="Previous annotation"
					title="Previous (K / ↑)"
					onclick={() => controller.prev()}
				>
					<ChevronUp class="size-3.5" />
				</Button>
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label="Next annotation"
					title="Next (J / ↓)"
					onclick={() => controller.next()}
				>
					<ChevronDown class="size-3.5" />
				</Button>
			</div>
		</div>

		{#if track}
			<TrackControls {controller} {track} />
			<!-- The track's keyframes in time order: a press goes there, the one at the playhead marked. -->
			<div class="flex flex-col gap-1 text-xs" role="group" aria-labelledby="detail-keyframes">
				<span id="detail-keyframes" class="text-muted-foreground">Keyframes</span>
				<ul class="flex flex-wrap gap-1" data-testid="detail-keyframes">
					{#each track.keyframes as k (k.id)}
						{@const here = k.t === controller.timeCursor}
						<li>
							<Button
								variant="outline"
								size="xs"
								class={[
									'font-mono tabular-nums',
									here && 'bg-secondary text-secondary-foreground border-transparent',
								]}
								aria-current={here ? 'true' : undefined}
								title={k.outside ? 'It leaves the picture here' : 'Go to this keyframe'}
								disabled={controller.seekTime === null}
								onclick={() => controller.seekTime?.(k.t)}
								>{controller.clockAt(k.t)}{k.outside ? ' · outside' : ''}</Button
							>
						</li>
					{/each}
				</ul>
			</div>
		{/if}

		<!-- TRANSCRIPTION — the row's text facet, offered per the CLASS's declaration: an OCR
		     paragraph declares `transcribe`, a detection box does not, and an unconstrained
		     canvas (no task, or a label no class covers) keeps the historical everywhere-
		     editable behaviour. This is the answer to "is transcription an attribute?": it is
		     neither a tool nor an attribute — it is the primary content column, declared per
		     class in the ontology. -->
		{#if controller.offersTranscription(row.label)}
			<label class="flex flex-col gap-1.5 text-xs" data-testid="transcription-field">
				<span class="text-muted-foreground">Transcription</span>
				<Input
					size="sm"
					disabled={readOnly}
					value={row.text}
					placeholder="—"
					oninput={(e) => controller.updateField(row.index, 'text', e.currentTarget.value)}
				/>
			</label>
		{/if}

		{#if controller.classDefs.length > 0}
			<!-- A task with classes: the class is one of them, picked by its button or its number key, never typed. -->
			{@const buttons = buttonsOf(offered, isTree(controller.classDefs), [row.label])}
			<div class="flex flex-col gap-1.5 text-xs" role="group" aria-labelledby="detail-class">
				<span id="detail-class" class="text-muted-foreground">Class</span>
				<div class="flex flex-wrap gap-1" data-testid="class-chips">
					{#each buttons as c (c.name)}
						{@const i = offered.indexOf(c)}
						<Button
							variant={row.label === c.name ? 'secondary' : 'outline'}
							size="xs"
							disabled={readOnly}
							title={controller.heldHint ?? classTitle(c, controller.classPlaces)}
							aria-pressed={row.label === c.name}
							aria-keyshortcuts={i < 9 ? String(i + 1) : undefined}
							onclick={() => controller.pickClass(c.name)}
						>
							<span
								class="size-2.5"
								style:background-color={controller.classColour.get(c.name)}
								aria-hidden="true"
							></span>
							{c.name}
							{#if i < 9}<Kbd class="h-4 min-w-4 px-1">{i + 1}</Kbd>{/if}
						</Button>
					{/each}
					{#if buttons.length < offered.length}
						<ClassMenu
							classes={controller.classDefs}
							{offered}
							colours={controller.classColour}
							current={row.label}
							disabled={readOnly}
							onpick={(name) => controller.pickClass(name)}
						/>
					{/if}
				</div>
				{#if !row.label}<span class="text-destructive"
						>No class yet: pick one to submit the item.</span
					>{/if}
			</div>
		{:else}
			<label class="flex flex-col gap-1.5 text-xs">
				<span class="text-muted-foreground">Label</span>
				<Input
					size="sm"
					disabled={readOnly}
					value={row.label}
					placeholder="—"
					oninput={(e) => controller.updateField(row.index, 'label', e.currentTarget.value)}
				/>
			</label>
		{/if}

		{#if controller.classDefs.length === 0 && controller.labelClasses.length && !readOnly}
			<!-- Quick-label chips ARE buttons, so they get the estate's button primitive (xs outline,
			     secondary while it is the row's current label) rather than a hand-rolled span. -->
			<div class="flex flex-wrap gap-1" title="Quick label (applies to the selection)">
				{#each controller.labelClasses as lc (lc)}
					<Button
						variant={row.label === lc ? 'secondary' : 'outline'}
						size="xs"
						aria-pressed={row.label === lc}
						onclick={() => controller.applyLabel(lc)}
					>
						{lc}
					</Button>
				{/each}
			</div>
		{/if}

		{#if track}
			<!-- A keyframe's group IS its track: edited on one keyframe it would split that keyframe off into a track of
			     its own, so the track is named here, as the list names it, and not offered for editing. -->
			<div class="flex items-center justify-between gap-2 text-xs">
				<span class="text-muted-foreground">Track</span>
				<span title={row.group} data-testid="detail-track">{controller.trackName(track.group)}</span
				>
			</div>
		{:else}
			<label class="flex flex-col gap-1.5 text-xs">
				<span class="text-muted-foreground">Group</span>
				<Input
					size="sm"
					disabled={readOnly}
					value={row.group}
					placeholder="—"
					oninput={(e) => controller.updateField(row.index, 'group', e.currentTarget.value)}
				/>
			</label>
		{/if}

		{#if attrSpecs.length > 0}
			<div class="flex flex-col gap-2 border-t pt-3" data-testid="attributes-panel">
				<span class="text-muted-foreground text-xs">Attributes</span>
				{#each attrSpecs as spec (spec.name)}
					<label class="flex items-center justify-between gap-2 text-xs">
						<span class="text-muted-foreground">
							{spec.name}{#if spec.required}<span
									class="text-destructive"
									title="required — submit refuses a {row.label} without it">*</span
								>{/if}
						</span>
						{#if spec.type === 'enum'}
							<div data-testid={`attr-${spec.name}`}>
								<Select
									disabled={readOnly}
									value={attrValues[spec.name] ?? ''}
									ariaLabel={spec.name}
									options={[
										{ value: '', label: '—' },
										...spec.choices.map((c) => ({ value: c, label: c })),
									]}
									onValueChange={(value) => controller.setAttribute(row.index, spec.name, value)}
									size="sm"
								/>
							</div>
						{:else if spec.type === 'bool'}
							<Checkbox
								disabled={readOnly}
								checked={attrValues[spec.name] === 'true'}
								aria-label={spec.name}
								data-testid={`attr-${spec.name}`}
								onCheckedChange={(on) =>
									controller.setAttribute(row.index, spec.name, on ? 'true' : 'false')}
							/>
						{:else}
							<Input
								size="sm"
								disabled={readOnly}
								type={spec.type === 'int' ? 'number' : 'text'}
								class="w-32 text-right"
								value={attrValues[spec.name] ?? ''}
								placeholder="—"
								data-testid={`attr-${spec.name}`}
								oninput={(e) =>
									controller.setAttribute(row.index, spec.name, e.currentTarget.value)}
							/>
						{/if}
					</label>
				{/each}
				{#each undeclared as [name, value] (name)}
					<div class="flex items-center justify-between gap-2 text-xs">
						<span class="min-w-0 truncate" title={value}
							><span class="text-muted-foreground">{name}</span> {value}</span
						>
						<Button
							variant="ghost"
							size="xs"
							disabled={readOnly}
							title="No attribute of {row.label}: the item cannot be submitted with it"
							aria-label={`Remove ${name}`}
							onclick={() => controller.setAttribute(row.index, name, '')}>Remove</Button
						>
					</div>
				{/each}
			</div>
		{/if}

		<dl
			class="grid grid-cols-2 gap-x-3 gap-y-1 text-xs"
			data-testid="annotation-provenance"
			title={provenanceOf(row) ?? undefined}
		>
			{#if fromModel}
				<dt class="text-muted-foreground">Model</dt>
				<dd class="truncate text-right" title={row.source}>{row.source.slice('model:'.length)}</dd>
				<dt class="text-muted-foreground">Model version</dt>
				<dd class="truncate text-right font-mono" data-testid="annotation-model-version">
					{row.modelVersion ?? '—'}
				</dd>
			{:else}
				<dt class="text-muted-foreground">Source</dt>
				<dd class="truncate text-right" title={row.source}>{row.source || '—'}</dd>
			{/if}
			{#if row.autoAccepted}
				<dt class="text-muted-foreground">Accepted</dt>
				<dd class="text-right" data-testid="annotation-accepted-by-model">by model, no person</dd>
			{/if}
			<dt class="text-muted-foreground">Score</dt>
			<dd class="text-right tabular-nums" data-testid="annotation-score">
				{row.confidence?.toFixed(2) ?? '—'}
			</dd>
			{#if row.uncertainty !== null}
				<dt class="text-muted-foreground">Uncertainty</dt>
				<dd class="text-right tabular-nums">{row.uncertainty.toFixed(2)}</dd>
			{/if}
		</dl>

		<!-- RELATIONS. Only rendered when the task DECLARES one: a link rail on a task with no
		     relations is a control that can produce nothing, which reads as broken rather than as
		     inapplicable. -->
		{#if controller.relationNames.length > 0}
			<div class="flex flex-col gap-2 border-t pt-3" data-testid="relations-panel">
				<span class="text-muted-foreground text-xs">Relations</span>
				<div class="flex flex-wrap gap-1" hidden={readOnly}>
					{#each controller.relationNames as name (name)}
						<Button
							variant={controller.linkMode === name ? 'secondary' : 'outline'}
							size="sm"
							aria-pressed={controller.linkMode === name}
							data-testid="link-mode-{name}"
							title="Link this annotation to another — then click the target"
							onclick={() => controller.toggleLinkMode(name)}
						>
							<LinkHorizontal class="size-3.5" />
							{name}
						</Button>
					{/each}
				</div>
				{#if controller.linkMode}
					<!-- The armed state SAYS what it is waiting for. Without this the mode is invisible
					     and the next click looks like it did nothing. -->
					<p class="text-muted-foreground text-xs" data-testid="link-hint">
						{controller.pendingLinkFrom
							? 'Now click the target annotation on the canvas.'
							: 'Click the source annotation.'}
					</p>
				{/if}
				{#each links as link (link.name + link.from_shape + link.to_shape)}
					<div class="flex items-center justify-between gap-2 text-xs">
						<span class="truncate">
							<Chip label={link.name} />
							<span
								class="text-muted-foreground"
								title={otherEnd(link, row.id)}
								data-testid="link-end">{endLabel(link, row.id)}</span
							>
						</span>
						<Button
							variant="ghost"
							size="icon-sm"
							hidden={readOnly}
							aria-label="Remove this link"
							title="Remove this link"
							data-testid="unlink"
							onclick={() => controller.removeLink(link)}
						>
							<LinkHorizontalOff class="size-3.5" />
						</Button>
					</div>
				{/each}
			</div>
		{/if}

		<div class="flex gap-1" hidden={readOnly}>
			<Button
				variant="secondary"
				size="sm"
				class="flex-1"
				title={row.status === 'prediction'
					? 'Keep the proposal & advance (A / Enter)'
					: 'Accept & advance (A / Enter)'}
				onclick={() => controller.acceptAndAdvance('accepted')}
			>
				<!-- A person keeps a model's proposal; any other row is accepted. -->
				<Check class="size-3.5" />
				{row.status === 'prediction' ? 'Keep' : 'Accept'}
			</Button>
			<Button
				variant="secondary"
				size="sm"
				class="flex-1"
				title="Reject &amp; advance (R)"
				onclick={() => controller.acceptAndAdvance('rejected')}
			>
				<X class="size-3.5" /> Reject
			</Button>
			{#if fromModel && row.status !== 'prediction'}
				<!-- Only a model's row is a proposal: a person's is never made one. -->
				<Button
					variant="ghost"
					size="icon-sm"
					title="Make it a proposal again"
					aria-label="Make it a proposal again"
					data-testid="reset-to-proposal"
					onclick={() => controller.setStatus(row.index, 'prediction')}
				>
					<RotateCcw class="size-3.5" />
				</Button>
			{/if}
		</div>
	</div>
{/if}
