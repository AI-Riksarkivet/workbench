<script lang="ts">
	// Compare-versions panel (lives inside the sidebar): the saves of this item's work the annotator keeps (version ·
	// time · who · count), and any past save's rows diffed against the current ones. Opt-in (an extra fetch),
	// lazy-loaded. The reads are `#lib/api/annotations.api.ts`'s and the diff `@workbench/labeling/history`'s; this is
	// the view.
	import { ListRow } from '@ui-kit/core/list-row';
	import {
		diffSignatures,
		type AnnotationVersion,
		type RowDiff,
	} from '@workbench/labeling/history';
	import { fetchVersions, fetchVersionSignatures } from '#lib/api/annotations.api.ts';
	import { shortPrincipal } from '#lib/identity/subject.ts';
	import { formatDateTime } from '#lib/dates.ts';
	import SidebarSection from './SidebarSection.svelte';
	import type { AnnotatorController } from './controller.svelte.ts';

	let { controller }: { controller: AnnotatorController } = $props();

	let open = $state(false);
	/** The kept saves, read while the panel is open and again after each save that lands: a list read once would keep
	 *  naming an older save "current". */
	const history = $derived.by((): Promise<AnnotationVersion[]> | null => {
		void controller.lastSavedAt;
		const url = controller.annotationsUrl;
		return !open || !url ? null : fetchVersions(url);
	});
	let selected = $state<number | null>(null);
	let diff = $state<RowDiff | null>(null);
	let diffing = $state(false);
	let diffError = $state<string | null>(null);

	async function compare(v: number): Promise<void> {
		const url = controller.annotationsUrl;
		if (!url) return;
		if (selected === v) {
			selected = null;
			diff = null;
			diffError = null;
			return;
		}
		selected = v;
		diff = null;
		diffError = null;
		diffing = true;
		try {
			const past = await fetchVersionSignatures(url, v);
			if (selected !== v) return; // a newer selection superseded this fetch (latest-wins)
			diff = diffSignatures(past, controller.currentSignatures);
		} catch (e) {
			if (selected !== v) return;
			diffError = e instanceof Error ? e.message : 'compare failed';
		} finally {
			if (selected === v) diffing = false;
		}
	}
</script>

<SidebarSection title="History" bind:open data-testid="version-history">
	<div class="flex flex-col pb-2 *:[p]:px-3">
		{#await history}
			<p class="text-muted-foreground text-xs">Loading history…</p>
		{:then versions}
			{#if !versions || versions.length === 0}
				<p class="text-muted-foreground text-xs">No saves of this item yet.</p>
			{:else}
				{#each versions as v, i (v.version)}
					<ListRow
						label={v.authorName ?? shortPrincipal(v.author)}
						description="{formatDateTime(v.timestamp)}{i === 0 ? ' · current' : ''}"
						selection="pressed"
						selected={selected === v.version}
						class="py-1.5"
						title="Saved by {v.author}: compare it with the work as it is"
						onclick={() => compare(v.version)}
					>
						{#snippet leading()}
							<span class="text-muted-foreground w-7 font-mono text-xs tabular-nums"
								>v{v.version}</span
							>
						{/snippet}
						{#snippet trailing()}
							<span class="tabular-nums" title="annotations at this version"> {v.count}</span>
						{/snippet}
					</ListRow>
					{#if selected === v.version}
						<!-- Diff counters speak the same semantic tokens as the status dots:
						     success/destructive/warning, not a bespoke emerald-rose-amber trio. -->
						<div class="text-muted-foreground pr-3 pb-1.5 pl-13 text-xs">
							{#if diffing}
								comparing…
							{:else if diffError}
								<span class="text-destructive">compare failed: {diffError}</span>
							{:else if diff}
								vs current:
								<span class="text-success">+{diff.added.length}</span>
								<span class="text-destructive">−{diff.removed.length}</span>
								<span class="text-warning-ink">~{diff.changed.length}</span>
							{/if}
						</div>
					{/if}
				{/each}
			{/if}
		{:catch e}
			<p class="text-destructive text-xs">
				{e instanceof Error ? e.message : 'failed to load history'}
			</p>
		{/await}
	</div>
</SidebarSection>
