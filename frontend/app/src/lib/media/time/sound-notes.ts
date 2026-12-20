/**
 * What a time strip's two sound lanes say instead of drawing (`TimeStrip.svelte`'s `waveNote` and `spectrogramNote`):
 * while their reads are under way, when a read failed, and when the media has no sound stream. A `derive` that is away
 * fails both reads with one reason, said once, in the waveform's lane. Media with no sound is said in each lane, so
 * neither is left empty with no reason beside it. A sound stream that is silent is not this: its lanes are drawn, flat
 * and dark, as the data is.
 */
import type { ApiResult } from '#lib/api/client.ts';

/** What either lane's read answers that its note is decided by. */
type SoundRead = ApiResult<{ audio: boolean }> | undefined;

export interface SoundNotes {
	wave: string | null;
	spectrogram: string | null;
}

/** The lanes' notes for the waveform's read and the spectrogram plan's (null where it is not asked for: no lane, or
 *  hidden), of media called `noun`. */
export function soundNotes(peaks: SoundRead, plan: SoundRead | null, noun: string): SoundNotes {
	const silent = `This ${noun} has no sound.`;
	const wave =
		peaks === undefined
			? 'Reading the waveform…'
			: !peaks.ok
				? `The waveform could not be read: ${peaks.detail}`
				: !peaks.data.audio
					? silent
					: null;
	if (plan === null) return { wave, spectrogram: null };
	if (peaks && !peaks.ok && plan && !plan.ok && peaks.detail === plan.detail)
		return {
			wave: `The waveform and the spectrogram could not be read: ${plan.detail}`,
			spectrogram: null,
		};
	const spectrogram =
		plan === undefined
			? 'Reading the spectrogram…'
			: !plan.ok
				? `The spectrogram could not be read: ${plan.detail}`
				: !plan.data.audio
					? 'No sound, so no spectrogram.'
					: null;
	return { wave, spectrogram };
}
