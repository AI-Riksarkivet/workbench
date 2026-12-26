<script lang="ts">
	/**
	 * The Results panel's search, one row: the mode, the query (two in Hybrid), an attached image, and Search. Its dials
	 * are `dials`, which the toolbar's Settings and Help share; the filters are the toolbar's Filters, on `spec`.
	 */
	import { Button } from '@ui-kit/core';
	import FitItem from '#lib/dock/FitItem.svelte';
	import FitTip from '#lib/dock/FitTip.svelte';
	import { Select } from '@ui-kit/core/select';
	import { Input } from '@ui-kit/core/input';
	import type { SelectOption } from '@ui-kit/core/select';
	import { activeView } from '@workbench/explorer-api';
	import { serviceHealth } from '#lib/explore/service-health.svelte.ts';
	import { PICTURE_TYPES, type SearchDials } from '#lib/explore/search-dials.svelte.ts';
	import { FileImage, Paperclip, Search, X } from '@lucide/svelte';
	import { on } from 'svelte/events';

	let { dials, onsubmit }: { dials: SearchDials; onsubmit: () => void } = $props();

	// A raw vector-space key as a dial label, in sentence case ('audio' → 'Audio', 'frame_caption' → 'Frame caption').
	const humanize = (key: string): string => {
		const words = key.replace(/[_-]+/g, ' ');
		return words.charAt(0).toUpperCase() + words.slice(1);
	};

	// Offered search kinds come from the dataset's declared modes — a mode the
	// dataset lacks (e.g. no Scene captions, no vectors) never shows, and one whose part of
	// the description its tables do not hold is listed disabled with why. The named
	// roles keep their friendly labels; ANY OTHER declared text-embedding space
	// (a new embedding column) appears as its own option keyed by its space name,
	// so a fresh embedding is searchable with no code change here. Image-encoder
	// spaces use the Image attach affordance instead of a dial entry.
	// A mode is offered when the DATASET declares it AND the DEPLOYMENT can serve it: a deployment with no
	// embedding service answers `mode=semantic` and `mode=hybrid` with 503 "embed …" (measured through the
	// ingress on 2026-07-26), so offering them there only earns a failure toast that explains nothing.
	//
	// Disabled rather than hidden, on purpose. Hiding says "this dataset has no vectors", which is a
	// different and wrong story — the corpus HAS 145k vector-bearing chunks. Disabled with the reason says
	// "this exists but the encoder is down", which is the truth and is actionable.
	const encoderModes = new Set(['meaning', 'both']);
	const kindOptions = $derived.by<SelectOption[]>(() => {
		const view = activeView();
		const blocked = !serviceHealth.canEmbed;
		const opts: SelectOption[] = [];
		const lost = (value: string, label: string, why: string | null): void => {
			if (why !== null) opts.push({ value, label: `${label} (${why})`, disabled: true });
		};
		if (view.hasMode('fts')) opts.push({ value: 'keyword', label: 'Keyword' });
		else lost('keyword', 'Keyword', view.faultOf('search.fts'));
		if (view.hasMode('semantic')) opts.push({ value: 'meaning', label: 'Vector' });
		else lost('meaning', 'Vector', view.faultOf('vectors.'));
		if (view.hasMode('hybrid')) opts.push({ value: 'both', label: 'Hybrid' });
		if (view.hasMode('scene')) opts.push({ value: 'scene', label: 'Scene' });
		const named = new Set(['semantic', 'visual', 'scene']);
		for (const s of view.vectorSpaces) {
			if (!named.has(s.key) && s.encoder !== 'image') {
				opts.push({ value: s.key, label: humanize(s.key) });
			}
		}
		// Every non-keyword, non-scene mode needs a query encoder; a declared embedding space does too.
		return opts.map((o) =>
			blocked &&
			!o.disabled &&
			(encoderModes.has(o.value) || !['keyword', 'scene'].includes(o.value))
				? { ...o, label: `${o.label} — encoder offline`, disabled: true }
				: o,
		);
	});

	// The first declared IMAGE-embedding space (any key — not just `visual`) — an
	// image-only query runs this mode, and its presence gates the Image attach
	// affordance below. So an image embedding under any name still gets upload.
	const hasVisual = $derived(activeView().vectorSpaces.some((s) => s.encoder === 'image'));

	// Keep `kind` valid if the dataset doesn't offer the current mode — or if the deployment stopped being
	// able to serve it (the encoder went down while a vector mode was selected). Falls back to the first
	// SELECTABLE option, so it cannot land on a disabled one.
	$effect(() => {
		const usable = kindOptions.filter((o) => !o.disabled);
		if (usable.length > 0 && !usable.some((o) => o.value === dials.kind)) {
			dials.kind = usable[0]!.value;
		}
	});

	let imagePreview: string | null = $state(null);
	$effect(() => {
		if (dials.imageFile) {
			const url = URL.createObjectURL(dials.imageFile);
			imagePreview = url;
			return () => URL.revokeObjectURL(url);
		}
		imagePreview = null;
	});

	/** Whether the browser can draw the picture; it reads no TIFF. */
	let drawable = $derived.by(() => {
		void imagePreview;
		return true;
	});

	let fileInput = $state<HTMLInputElement | null>(null);

	function dropZone(node: HTMLElement) {
		const onDragOver = (e: DragEvent) => e.preventDefault();
		const onDrop = (e: DragEvent) => {
			e.preventDefault();
			const f = e.dataTransfer?.files?.[0];
			if (hasVisual && f) dials.attach(f);
		};
		const offDragOver = on(node, 'dragover', onDragOver);
		const offDrop = on(node, 'drop', onDrop);
		return () => {
			offDragOver();
			offDrop();
		};
	}

	/** Placeholder for the single query box (non-hybrid modes). */
	const singlePlaceholder = $derived(
		dials.kind === 'scene'
			? "Describe what's on screen…"
			: dials.kind === 'meaning'
				? 'Search by meaning…'
				: 'Search this dataset…',
	);
</script>

<!-- One row: the panel's search line. Image search also takes a file dropped on it. -->
<form
	class="flex w-full min-w-0 items-center gap-1.5"
	{@attach dropZone}
	onsubmit={(e) => {
		e.preventDefault();
		onsubmit();
	}}
>
	<Select size="sm" bind:value={dials.kind} options={kindOptions} ariaLabel="Search mode" />
	<!-- The query keeps a box wide enough to type in: Search gives up its word before the box shrinks to its floor. -->
	<FitItem id="search-query" steps="truncate:6:96" class="flex-1">
		{#if dials.kind === 'both'}
			<Input
				bind:value={dials.q}
				type="search"
				data-dataset-search
				size="sm"
				class="flex-1"
				placeholder="Keyword: exact words"
				aria-label="Keyword (FTS)"
			/>
			<Input
				bind:value={dials.qVec}
				type="search"
				size="sm"
				class="flex-1"
				placeholder="Vector: by meaning"
				aria-label="Vector: search by meaning"
			/>
		{:else}
			<Input
				bind:value={dials.q}
				type="search"
				data-dataset-search
				size="sm"
				class="flex-1"
				placeholder={singlePlaceholder}
			/>
		{/if}
	</FitItem>
	{#if hasVisual}
		{#if imagePreview && dials.imageFile}
			<span
				class="border-border bg-muted flex h-7 shrink-0 items-center gap-0.5 rounded-sm border px-0.5"
				title={dials.imageFile.name}
			>
				{#if drawable}
					<img
						src={imagePreview}
						alt={dials.imageFile.name}
						class="h-5.5 w-auto rounded-xs object-cover"
						onerror={() => (drawable = false)}
					/>
				{:else}
					<FileImage class="size-4" aria-label={dials.imageFile.name} />
				{/if}
				<Button
					variant="ghost"
					size="icon-xs"
					title="Remove image"
					aria-label="Remove image"
					onclick={(event) => {
						// The button leaves with the picture: the search it was part of takes the focus.
						const form = event.currentTarget.closest('form');
						dials.imageFile = null;
						form?.querySelector<HTMLElement>('[data-dataset-search]')?.focus();
					}}
				>
					<X />
				</Button>
			</span>
		{:else}
			<FitItem id="search-image" steps="icon:1">
				<FitTip tip="Attach an image (dropping one works too) to search by visual similarity">
					{#snippet control(props)}
						<Button
							{...props}
							type="button"
							variant="ghost"
							size="sm"
							aria-label="Image"
							onclick={() => fileInput?.click()}
						>
							<Paperclip />
							<span data-fit-word>Image</span>
						</Button>
					{/snippet}
				</FitTip>
			</FitItem>
		{/if}
		<input
			bind:this={fileInput}
			type="file"
			accept={PICTURE_TYPES.join()}
			class="hidden"
			onchange={(e) => {
				const f = e.currentTarget.files?.[0];
				if (f) dials.attach(f);
				e.currentTarget.value = '';
			}}
		/>
	{/if}
	<FitItem id="search-submit" steps="icon:4">
		<FitTip tip="Search">
			{#snippet control(props)}
				<Button {...props} type="submit" size="sm" aria-label="Search">
					<Search />
					<span data-fit-word>Search</span>
				</Button>
			{/snippet}
		</FitTip>
	</FitItem>
</form>
