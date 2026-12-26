/** A recording's or a video's time line, for any app: what the README says of each. */
export { default as Timeline } from './Timeline.svelte';
export type { Mark } from './marks.ts';
export type { Source } from './reading.svelte.ts';
export { default as MediaTransport } from './transport/MediaTransport.svelte';
export { default as Sound } from './transport/Sound.svelte';
export { ElementTransport } from './transport/element-transport.svelte.ts';
export { Playback, type PlaybackOptions } from './transport/playback.svelte.ts';
export {
	startOver,
	type TransportHost,
	type TransportStage,
	type VideoTransport,
} from './transport/transport.ts';
export { default as StripNotes } from './strip/StripNotes.svelte';
export { default as StripZoom } from './strip/StripZoom.svelte';
export { default as TimeStrip } from './strip/TimeStrip.svelte';
export { presentedFrames } from './strip/ticker.ts';
export { SpectrogramChoice } from './spectrogram/choice.svelte.ts';
export { soundNotes } from './sound-notes.ts';
