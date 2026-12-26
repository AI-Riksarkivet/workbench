<script lang="ts">
	/** Two pictures with their labels, only to look at: what is pointed at is said beside the pointer, and a label is
	 *  chosen by a press on it or in the list under its picture. */
	import { ImageLabels, LabelledImage, type LabelAt } from '@workbench/image';
	import { Button } from '@ui-kit/core/button';
	import { COLOURS, EVENING, MORNING, tableOf } from './harbour.ts';

	/** The second picture is handed over as bytes, which this page fetches itself, so that they did not come is its own to
	 *  say; the first as its address, which the viewer asks for. */
	let evening = $state.raw<Blob | null>(null);
	let missed = $state(false);
	async function fetchEvening(): Promise<void> {
		missed = false;
		try {
			const answer = await fetch('/evening.png');
			if (!answer.ok) throw new Error(answer.statusText);
			evening = await answer.blob();
		} catch {
			missed = true;
		}
	}
	void fetchEvening();
	const [first, second] = [new ImageLabels(), new ImageLabels()];
	const pair = $derived([
		{ name: 'Morning', labels: MORNING, src: '/morning.png', over: first },
		{ name: 'Evening', labels: EVENING, src: evening, over: second },
	]);
	/** Each side keeps its viewer when the two change places, and is handed the other's picture and labels. */
	let swapped = $state(false);
	const sides = $derived(swapped ? pair.toReversed() : pair);
	for (const [labels, over] of [
		[MORNING, first],
		[EVENING, second],
	] as const)
		over.draw([{ key: 'labels', table: tableOf(labels), colours: COLOURS }]);

	const at = (row: number): LabelAt => ({ key: 'labels', row });
</script>

<main class="bg-background text-foreground flex h-dvh flex-col text-sm">
	<header class="flex h-12 shrink-0 items-center gap-4 px-4">
		<h1 class="font-medium">Two days in the harbour</h1>
		<Button variant="ghost" size="sm" onclick={() => (swapped = !swapped)}>Change places</Button>
		<a class="text-muted-foreground hover:text-foreground ml-auto text-xs" href="/">Draw labels</a>
	</header>
	<div class="flex min-h-0 flex-1 gap-2 px-2 pb-2">
		{#each sides as { name, labels, src, over }, side (side)}
			<section
				class="bg-card border-border flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border"
				aria-label={name}
			>
				<div class="min-h-0 flex-1">
					{#if src !== null}
						<LabelledImage {src} label={name} keyboard labels={over} onpick={() => {}}>
							{#snippet said({ row })}
								<p class="font-medium">{labels[row]?.name}</p>
								<p class="text-muted-foreground">{labels[row]?.kind}</p>
							{/snippet}
						</LabelledImage>
					{:else if missed}
						<div class="flex h-full flex-col items-center justify-center gap-2">
							<p>The picture could not be fetched.</p>
							<Button variant="secondary" size="sm" onclick={fetchEvening}>Try again</Button>
						</div>
					{/if}
				</div>
				<div class="flex h-10 shrink-0 items-center gap-1 px-2" role="group" aria-label="Labels">
					{#each labels as label, row (label.name)}
						<Button
							variant="ghost"
							size="xs"
							aria-pressed={over.selected?.row === row}
							class="aria-pressed:bg-muted"
							onclick={() => over.select(over.selected?.row === row ? null : at(row))}
							onpointerenter={() => over.light(at(row))}
							onpointerleave={() => over.light(null)}>{label.name}</Button
						>
					{/each}
				</div>
			</section>
		{/each}
	</div>
</main>
