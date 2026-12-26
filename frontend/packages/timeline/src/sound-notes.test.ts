import { describe, expect, it } from 'vitest';
import { soundNotes } from './sound-notes.ts';

const sound = { ok: true as const, data: { audio: true } };
const none = { ok: true as const, data: { audio: false } };
const failed = (detail: string) => ({ ok: false as const, status: 503, detail });

describe('what a strip’s sound lanes say', () => {
	it('says each lane’s own state, and once for both what is true of both', () => {
		expect(soundNotes(undefined, undefined, 'recording')).toEqual({
			wave: 'Reading the waveform…',
			spectrogram: 'Reading the spectrogram…',
		});
		expect(soundNotes(sound, sound, 'recording')).toEqual({ wave: null, spectrogram: null });
		// One reason for both: said once, in the waveform's lane.
		expect(soundNotes(failed('derive is away'), failed('derive is away'), 'recording')).toEqual({
			wave: 'The waveform and the spectrogram could not be read: derive is away',
			spectrogram: null,
		});
		expect(soundNotes(failed('busy'), sound, 'recording')).toEqual({
			wave: 'The waveform could not be read: busy',
			spectrogram: null,
		});
		expect(soundNotes(sound, failed('busy'), 'recording').spectrogram).toBe(
			'The spectrogram could not be read: busy',
		);
		// No sound stream: said in each lane, so the spectrogram's empty lane says why it is empty; a spectrogram hidden
		// says nothing.
		expect(soundNotes(none, none, 'film')).toEqual({
			wave: 'This film has no sound.',
			spectrogram: 'No sound, so no spectrogram.',
		});
		expect(soundNotes(undefined, null, 'recording')).toEqual({
			wave: 'Reading the waveform…',
			spectrogram: null,
		});
	});
});
