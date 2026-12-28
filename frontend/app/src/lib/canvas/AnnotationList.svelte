<script lang="ts">
	// Searchable annotation list — the review queue. Predictions first, highest
	// uncertainty first (the active-learning order), then click to select on canvas.
	// Only the entries in view are drawn, a few more on each side (`list-window.ts`): an item of thousands of shapes
	// would otherwise build, style and lay out every one of them, which held its opening for hundreds of milliseconds.
	// Each entry is measured once drawn; the space of the rest is the list's padding, and each entry says where it is
	// in the whole list (aria-setsize, aria-posinset), so a screen reader reads the list as long as it is.
	// The filter is @ui-kit/core's DataTableTextFilter — the same search-icon + input pairing the
	// data/admin list toolbars use. Each entry is the package's ListRow: its name (in the secondary colour when it has
	// no class to be named by), a line each for what else it says (its time or its track's keyframes, its text, the model
	// that made it), its class's mark or its track's number before it and its status after.
	import { DataTableTextFilter } from '@ui-kit/core/data-table';
	import { Chip } from '@ui-kit/core/chip';
	import { ClassMark } from '@ui-kit/core/class-mark';
	import { ListRow } from '@ui-kit/core/list-row';
	import { StatusMark } from '@ui-kit/core/status-mark';
	import { EyeOff } from '@lucide/svelte';
	import { shapeTypeLabel } from '@workbench/labeling/shape-types';
	import { statusTone, statusWord } from './statusStyle.ts';
	import { provenanceOf } from '#lib/labels/annotation-rows.ts';
	import type { AnnotatorController } from './controller.svelte.ts';
	import TrackControls from './temporal/TrackControls.svelte';
	import { secondsOf, type TimeBase } from '@workbench/timeline/time-base';
	import { formatClockRange } from '@workbench/timeline/clock';
	import { tick, untrack } from 'svelte';
	import type { Attachment } from 'svelte/attachments';
	import { offsetsOf, windowOf } from './list-window.ts';
	import { counted } from '#lib/words.ts';

	let { controller }: { controller: AnnotatorController } = $props();

	let filter = $state('');

	// A segment's time range (audio/video rows), its units read in their time base, to the tenth of a second or as
	// fine as its own length needs; null when it has no time span.
	function timeRange(
		tStart: number | null,
		tEnd: number | null,
		base: TimeBase | null,
	): string | null {
		if (tStart == null || tEnd == null || base == null || tEnd <= tStart) return null;
		return formatClockRange(secondsOf(tStart, base), secondsOf(tEnd, base), base.num / base.den, 1);
	}

	// The review order lives on the controller (shared with accept-and-advance); the
	// list only adds its text filter on top.
	const queue = $derived(
		controller.listEntries.filter(({ row: r }) => {
			const q = filter.trim().toLowerCase();
			if (!q) return true;
			return (r.text + ' ' + r.label + ' ' + r.group).toLowerCase().includes(q);
		}),
	);

	type Entry = (typeof queue)[number];
	const keyOf = ({ row, track }: Entry): string =>
		track ? `track:${track.group}` : `${row.index}`;
	/** Where an entry's height is kept: by its annotation's id, which a reload renumbering the rows does not move. */
	const heightKey = ({ row, track }: Entry): string =>
		track ? `track:${track.group}` : `id:${row.id}`;

	/** Entries drawn past each edge of the view, so a scroll or a Tab reaches drawn entries before the window moves. */
	const OVERSCAN = 8;
	/** An entry's height before it is measured, until some are: one line of text and its padding. */
	const ESTIMATE = 36;

	/** The entries the list keeps room for in the shortest window. */
	const LEAST = 3;

	let scroller = $state<HTMLDivElement | null>(null);
	let top = $state(0);
	// The view's height before it is measured: as tall as a sidebar usually is, so the first drawing fills it.
	let viewHeight = $state(800);
	// Each entry's height as measured, by `heightKey`: not state, since thousands of reads would each be tracked;
	// `measured` says when it changed.
	const heights = new Map<string, number>();
	let measuredTotal = 0;
	let measured = $state(0);
	/** Whether the view was last scrolled to the end of the list: kept there as its entries are measured. */
	let atEnd = false;

	const estimate = $derived.by(() => {
		void measured;
		return heights.size > 0 ? measuredTotal / heights.size : ESTIMATE;
	});
	const offsets = $derived.by(() => {
		void measured;
		return offsetsOf(queue.length, (i) => heights.get(heightKey(queue[i]!)) ?? estimate);
	});
	const shown = $derived(windowOf(offsets, top, viewHeight, OVERSCAN));
	const drawn = $derived(queue.slice(shown.first, shown.end));

	/** The first drawn entry the view shows, and where it is on screen. */
	function anchorIn(node: HTMLElement): { entry: HTMLElement; y: number } | null {
		const top = node.getBoundingClientRect().top;
		for (const entry of node.querySelectorAll<HTMLElement>('li[data-entry]')) {
			const box = entry.getBoundingClientRect();
			if (box.bottom > top) return { entry, y: box.top };
		}
		return null;
	}

	// A measurement changes the estimate of every entry not yet drawn, and so where those after them start: the entry at
	// the top of the view is kept where it is on screen, or the view would move away from what the reader looks at. A
	// view the reader scrolled to the end is kept at the end instead (`atEnd`): the last entries, measured taller than
	// the estimate, would otherwise be pushed below it.
	const observer = new ResizeObserver((records) => {
		let changed = false;
		for (const record of records) {
			const target = record.target as HTMLElement;
			const key = target.dataset['entry'];
			if (key === undefined || !target.isConnected) continue;
			const height = record.borderBoxSize[0]?.blockSize ?? record.contentRect.height;
			const was = heights.get(key);
			if (was === height) continue;
			measuredTotal += height - (was ?? 0);
			heights.set(key, height);
			changed = true;
		}
		if (!changed) return;
		const node = scroller;
		const anchor = node === null ? null : anchorIn(node);
		const end = atEnd;
		measured += 1;
		if (node === null || (anchor === null && !end)) return;
		void tick().then(() => {
			if (scroller !== node) return;
			if (end) node.scrollTop = node.scrollHeight;
			else if (anchor?.entry.isConnected)
				node.scrollTop += anchor.entry.getBoundingClientRect().top - anchor.y;
			else return;
			top = node.scrollTop;
		});
	});

	/** The entry holding the focus, by `heightKey`: when the window leaves it undrawn, the focus goes to the list rather
	 *  than to the page. */
	let focusedEntry: string | null = null;

	/** Keep each drawn entry's height as it is laid out, and the focus in the list when the entry holding it leaves. */
	const measure: Attachment<HTMLElement> = (node) => {
		observer.observe(node);
		return () => {
			observer.unobserve(node);
			if (node.dataset['entry'] !== focusedEntry) return;
			const list = scroller;
			void tick().then(() => {
				if (list?.isConnected && !list.contains(document.activeElement))
					list.focus({ preventScroll: true });
			});
		};
	};
	$effect(() => () => observer.disconnect());

	const viewport: Attachment<HTMLDivElement> = (node) => {
		scroller = node;
		const sized = new ResizeObserver(() => (viewHeight = node.clientHeight));
		sized.observe(node);
		return () => {
			sized.disconnect();
			scroller = null;
		};
	};

	// The selection, made on the canvas or here, is scrolled into view: its place from the heights known, then the entry
	// itself once drawn, as near as it needs to move.
	$effect(() => {
		const selected = controller.selectedIndex;
		const node = scroller;
		if (selected === null || node === null) return;
		untrack(() => {
			const at = queue.findIndex(({ row, track }) =>
				track ? track.keyframes.some((k) => k.index === selected) : row.index === selected,
			);
			if (at < 0) return;
			const from = offsets[at]!;
			const to = offsets[at + 1]!;
			if (from < node.scrollTop || to > node.scrollTop + node.clientHeight)
				node.scrollTop = Math.max(0, from - (node.clientHeight - (to - from)) / 2);
			top = node.scrollTop;
			void tick().then(() =>
				node.querySelector(`[aria-posinset="${at + 1}"]`)?.scrollIntoView({ block: 'nearest' }),
			);
		});
	});

	/** What an entry is called in the list: a track by its class and number, a row by its class, else what it is. */
	function nameOf({ row: r, track }: Entry): string {
		if (track) return controller.trackName(track.group);
		if (r.label) return r.label;
		if (r.shape === 'text' && r.parentId === '') return 'Text';
		if (!controller.allowsUnlabelled) return 'No class yet';
		return r.shape ? shapeTypeLabel(r.shape) : 'Annotation';
	}

	/** A track's keyframes and the stretch they cover, as the list says it: `from` and `to` are units of the media's
	 *  time base, the controller's clock (`controller.clockBase`), which the rows are projected in. */
	function trackLine(keyframes: number, from: number, to: number): string {
		const at = (unit: number) => {
			const s = secondsOf(unit, controller.clockBase);
			return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
		};
		return `track · ${counted(keyframes, 'keyframe')} · ${at(from)}–${at(to)}`;
	}
</script>

<div class="flex flex-1 flex-col" data-testid="annotation-list">
	{#if controller.listEntries.length > 0 || filter !== ''}
		<div class="px-3 py-2">
			<DataTableTextFilter
				bind:value={filter}
				placeholder="Filter annotations…"
				class="max-w-none"
			/>
		</div>
	{/if}

	<!-- The entries not drawn are the list's padding, inside the box that scrolls: padding on the scrolling box itself
	     would be its least height, and a flex box cannot shrink below it. -->
	<!-- At least room for three entries, or for the item's own where they are fewer, whatever is above it
	     (`AnnotationSidebar.svelte`): its height is that least height and it grows past it, so the boxes holding it are
	     never shorter than that, and never as tall as every entry (a least height alone would leave the boxes holding it as
	     tall as their content). The filter leaves it as it is, so what is above stands still while one is typed. It takes
	     the focus when the entry holding it scrolls out of the drawn window. -->
	<div
		class="focus-visible:ring-ring flex-[1_0_auto] overflow-y-auto outline-none focus-visible:ring-2"
		style:height={controller.listEntries.length > 0
			? `${Math.min(LEAST, controller.listEntries.length) * estimate + 8}px`
			: undefined}
		tabindex="-1"
		role="region"
		aria-label="The item's annotations"
		data-testid="annotation-list-scroller"
		onscroll={(e) => {
			const node = e.currentTarget;
			top = node.scrollTop;
			atEnd = node.scrollTop > 0 && node.scrollTop + node.clientHeight >= node.scrollHeight - 1;
		}}
		{@attach viewport}
	>
		<ul
			class="px-1.5"
			aria-label="Annotations"
			onfocusin={(e) =>
				(focusedEntry =
					(e.target as HTMLElement).closest<HTMLElement>('li[data-entry]')?.dataset['entry'] ??
					null)}
			onfocusout={(e) => {
				// Focus leaving for somewhere else: an entry removed from under it gives no such place.
				const to = e.relatedTarget;
				if (to instanceof Node && !e.currentTarget.contains(to)) focusedEntry = null;
			}}
			style:padding-top="{offsets[shown.first]}px"
			style:padding-bottom="{offsets[queue.length]! - offsets[shown.end]! + 8}px"
		>
			{#each drawn as entry, k (keyOf(entry))}
				{@const { row: r, track } = entry}
				{@const range = track
					? trackLine(track.keyframes.length, track.from, track.to)
					: timeRange(r.tStart, r.tEnd, r.timeBase)}
				{@const made = provenanceOf(r)}
				{@const pressed =
					controller.selectedIndex === r.index || controller.selectedSet.has(r.index)}
				{@const lined = range !== null || Boolean(r.text) || Boolean(made)}
				<li
					data-entry={heightKey(entry)}
					aria-setsize={queue.length}
					aria-posinset={shown.first + k + 1}
					{@attach measure}
				>
					<!-- `pressed`: a plain list whose rows are toggles, several of which may be chosen at once (Shift, Ctrl or Meta
					     adds one or takes it away, a plain click chooses it alone), so each says whether it is chosen
					     (`aria-pressed`), which `current`, one row of a set, cannot say of several. A press toggles: a plain click on
					     the one row chosen lets it go, as the toggle button's pattern asks. It is no listbox, since the list owns no
					     arrow keys and Tab reaches each row and its track's controls. -->
					{#snippet lines()}
						<!-- Each line of what else the entry says is one of the row's secondary lines, cut on its own. -->
						{#if range}
							<span
								class="font-mono tabular-nums"
								title={track ? 'the track’s keyframes' : 'segment time'}
								data-testid={track ? 'track-entry' : undefined}>{range}</span
							>
						{/if}
						{#if r.text}
							<span>{r.text}</span>
						{/if}
						{#if made}
							<!-- Which model made it, at which version and score: shown kept or still proposed. -->
							<span
								class="font-mono tabular-nums"
								title="made by a model: its name, version and score"
								data-testid="annotation-made-by">{made}</span
							>
						{/if}
					{/snippet}
					<ListRow
						label={nameOf(entry)}
						unnamed={!r.label && !(r.shape === 'text' && r.parentId === '')}
						selection="pressed"
						selected={pressed}
						description={lined ? lines : undefined}
						class="px-2 py-1.5"
						onclick={(e) =>
							e.shiftKey || e.metaKey || e.ctrlKey
								? controller.toggleSelect(r.index)
								: pressed && controller.selectedSet.size <= 1 && controller.linkMode === null
									? controller.select(null)
									: controller.pick(r.index)}
					>
						{#snippet leading()}
							{#if track}
								<!-- A track's number on its class's colour: two objects of one class told apart at a glance. -->
								<ClassMark
									colour={controller.classColour.get(track.label)}
									number={controller.trackNumbers.get(track.group)}
									data-testid="track-number"
								/>
							{:else}
								<ClassMark
									colour={r.label ? controller.classColour.get(r.label) : undefined}
									title={r.label || 'no class'}
								/>
							{/if}
						{/snippet}
						{#snippet trailing()}
							{#if controller.hiddenShapes.has(r.index)}
								<span title="Hidden">
									<EyeOff class="size-3.5" aria-hidden="true" /><span class="sr-only">hidden</span>
								</span>
							{/if}
							{#if r.status === 'rejected'}
								<!-- Turned down: said in words, since it is left out of what is published; the mark is then its
								     colour alone, so the status is read once. -->
								<StatusMark tone={statusTone(r.status)} />
								<Chip
									label="rejected · not published"
									title={statusWord(r.status)}
									data-testid="not-published"
								/>
							{:else}
								<StatusMark
									tone={statusTone(r.status)}
									label={statusWord(r.status)}
									title={statusWord(r.status)}
								/>
							{/if}
							{#if r.uncertainty != null}
								<span class="tabular-nums" title="How unsure the model is of it, 0 to 1"
									><span class="sr-only">uncertainty </span>{r.uncertainty.toFixed(2)}</span
								>
							{/if}
						{/snippet}
					</ListRow>
					{#if track}
						<TrackControls {controller} {track} class="pr-2 pb-1 pl-10" />
					{/if}
				</li>
			{:else}
				<li class="text-muted-foreground px-1.5 py-2 text-sm">
					{filter.trim() !== ''
						? 'No annotation matches.'
						: controller.editing
							? 'Nothing is marked yet. What you mark is listed here.'
							: 'Nothing is marked on this item.'}
				</li>
			{/each}
		</ul>
	</div>
</div>
