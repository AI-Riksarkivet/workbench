/** The marks of the three pages, all made up, and how they are handed to the time line: an Arrow table, a row a mark. */
// These pages stand for an app that has nothing of the workbench but the time line, which asks for an Arrow table and not
// for the page's store: they decode their files as such an app does.
// oxlint-disable-next-line no-restricted-imports
import { Int64, Table, tableFromIPC, Utf8, vectorFromArray } from 'apache-arrow';

/** A mark, its times whole numbers: the recordings' samples, the film's frames. */
export interface Mark {
	kind: string;
	name: string;
	start: number;
	/** Null for a moment. */
	end: number | null;
}

/** What the recordings' times are counted in: samples, 16,000 a second. */
export const SAMPLES = { num: 1, den: 16_000 };
/** What the film's are: frames, 25 a second. */
export const FRAMES = { num: 1, den: 25 };

/** The kinds, in the order their lanes stand in. */
export const KINDS = ['Bell', 'Gull', 'Horn', 'Cue'];

/** Each kind's colour. */
export const COLOURS: ReadonlyMap<string, string> = new Map([
	['Bell', '#d97706'],
	['Gull', '#7c3aed'],
	['Horn', '#0369a1'],
	['Cue', '#e11d48'],
]);

const mark = (kind: string, name: string, start: number, end: number | null): Mark => ({
	kind,
	name,
	start,
	end,
});

export const MORNING: readonly Mark[] = [
	mark('Bell', 'Bell, first stroke', 16_000, 38_400),
	mark('Bell', 'Bell, second stroke', 40_000, 62_400),
	mark('Cue', 'The first gull', 73_600, null),
	mark('Gull', 'Two short calls', 73_600, 94_400),
	mark('Gull', 'A long call', 104_000, 115_200),
	mark('Horn', 'The ferry leaves', 136_000, 176_000),
];

export const EVENING: readonly Mark[] = [
	mark('Horn', 'The ferry is back', 12_800, 44_800),
	mark('Gull', 'One call', 64_000, 73_600),
	mark('Bell', 'Six o’clock', 96_000, 166_400),
];

export const CROSSING: readonly Mark[] = [
	mark('Bell', 'Bell', 20, 55),
	mark('Cue', 'The mast is in', 11, null),
	mark('Gull', 'Two calls', 65, 98),
	mark('Bell', 'Bell again', 110, 145),
];

export const RETURN: readonly Mark[] = [
	mark('Horn', 'The ferry gives way', 10, 55),
	mark('Gull', 'One call', 80, 95),
];

/** The marks as the columns the time line reads, a lane for each kind. */
export function tableOf(marks: readonly Mark[]): Table {
	const text = (of: (mark: Mark) => string) => vectorFromArray(marks.map(of), new Utf8());
	return new Table({
		time_start: vectorFromArray(
			marks.map(({ start }) => BigInt(start)),
			new Int64(),
		),
		time_end: vectorFromArray(
			marks.map(({ end }) => (end === null ? null : BigInt(end))),
			new Int64(),
		),
		label: text(({ kind }) => kind),
		lane: text(({ kind }) => kind),
	});
}

/** The Arrow answer at `url`. What is thrown is what the time line says, beside its Try again. */
async function fetchTable(url: string, signal: AbortSignal): Promise<Table> {
	const answer = await fetch(url, { signal });
	if (!answer.ok) throw new Error(`the server answered ${answer.status}`);
	return tableFromIPC(new Uint8Array(await answer.arrayBuffer()));
}

/** What is drawn of a recording's sound, from the files beside it. */
export const soundOf = (name: string) => ({
	waveform: (signal: AbortSignal) => fetchTable(`/${name}-waveform.arrow`, signal),
	spectrogram: {
		plan: (signal: AbortSignal) => fetchTable(`/${name}-spectrogram.arrow`, signal),
		tile: (level: number, tile: number, signal: AbortSignal) =>
			fetchTable(`/${name}-spectrogram-${level}-${tile}.arrow`, signal),
	},
});
