/**
 * What the browser suite asks of a film on path A′, in a build for the suite or for development only: `hooks.client.ts`
 * installs the hooks, and the player hands itself over (`track`) under the same build constant, so a production build
 * carries none of it.
 *
 * - `__workbenchFilms()`: each open film's state: the frame drawn, its decoder's counts (`DecoderStats`), its ring's
 *   slots and bytes, the steps' times, and what the clock named at the last animation frame while playing.
 * - `__workbenchFilmCloseDecoder()`: every open film's decoder closed from outside, as the browser may close one on its
 *   own; the next frame wanted must make it again.
 * - `__workbenchRingBytes`, set before the app starts: the ring's byte budget, lowered to prove it is never passed.
 */
import type { FilmPlayer } from './player.svelte.ts';
import { setRingBytes } from './player.svelte.ts';

const open = new Set<FilmPlayer>();

/** Hand a player to the hooks; what is returned takes it back. */
export function track(player: FilmPlayer): () => void {
	open.add(player);
	return () => open.delete(player);
}

function films() {
	return [...open].map((player) => {
		const { film, decoder } = player;
		const shown = player.shown;
		return {
			resolution: film.resolution,
			width: film.width,
			height: film.height,
			sound: film.sound,
			soundStart: film.soundStart,
			notes: film.notes,
			shown: shown
				? {
						seq: shown.seq,
						pts: shown.pts,
						duration: shown.duration,
						seconds: player.secondsOf(shown),
					}
				: null,
			stats: { ...decoder.stats },
			queued: decoder.queued,
			error: decoder.error,
			shape: decoder.shape,
			ring: player.ringUse,
			current: player.current?.pts ?? null,
			steps: [...player.steps],
			skipped: player.skipped,
			missed: player.missed,
			drawnPlaying: player.drawnPlaying,
			drawn: [...player.drawn],
			named: player.named,
			clockSaid: player.clock.last,
			plays: player.plays,
			latency: player.latency,
			waiting: player.waiting,
			failure: player.failure,
			planesRefusal: player.planesRefusal,
			ringsMade: player.ringsMade,
		};
	});
}

function closeDecoders(): number {
	let closed = 0;
	for (const player of open) {
		const decoder = player.decoder.decoder;
		if (decoder && decoder.state !== 'closed') {
			decoder.close();
			closed += 1;
		}
	}
	return closed;
}

export function installTestHooks(): void {
	Object.assign(globalThis, {
		__workbenchFilms: films,
		__workbenchFilmCloseDecoder: closeDecoders,
	});
	const bytes = (globalThis as { __workbenchRingBytes?: unknown }).__workbenchRingBytes;
	if (typeof bytes === 'number') setRingBytes(bytes);
}
