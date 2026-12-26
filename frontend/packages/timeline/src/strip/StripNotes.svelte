<script lang="ts">
	/** What a time strip's sound lanes leave out, said under it: a waveform or a spectrogram that does not cover its
	 *  recording, and a part of the spectrogram that could not be read. */
	import { formatClock } from '../clock.ts';
	import { spectrogramCutNote, type SpectrogramPlan } from '../spectrogram/spectrogram.ts';
	import { cutNote, type Waveform } from '../waveform/peaks.ts';

	let {
		waveform,
		spectrogram,
		tilesNote,
		whose,
		class: className,
	}: {
		waveform: Waveform | null;
		spectrogram: SpectrogramPlan | null;
		/** `TimeStrip`'s own word on its tiles. */
		tilesNote: string | null;
		/** Whose bound stopped the waveform's decode, as `cutNote` takes it. */
		whose?: string;
		class?: string;
	} = $props();
	const waveCut = $derived(waveform ? cutNote(waveform, formatClock, whose) : null);
	const spectrogramCut = $derived(
		spectrogram ? spectrogramCutNote(spectrogram, formatClock) : null,
	);
	const said = $derived(['text-muted-foreground text-xs', className]);
</script>

{#if waveCut}<p class={said} data-testid="wave-cut">{waveCut}</p>{/if}
{#if spectrogramCut}<p class={said} data-testid="spectrogram-cut">{spectrogramCut}</p>{/if}
{#if tilesNote}<p class={said} data-testid="spectrogram-tiles-note">{tilesNote}</p>{/if}
