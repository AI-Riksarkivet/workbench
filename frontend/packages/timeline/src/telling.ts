/**
 * What an app is told of the time (`Timeline`'s `ontime`): each unit the playhead comes to, but for the one the app sent it
 * to itself, which would come back to it as if the reader had moved.
 */
export class Telling {
	#told = 0;
	/** Where the app sent the playhead, until it has been there. */
	#sent: number | null = null;

	/** The app sends the playhead to `unit`. */
	send(unit: number): void {
		this.#sent = unit === this.#told ? null : unit;
	}

	/** The reader moves it: wherever it comes to is told. */
	moved(): void {
		this.#sent = null;
	}

	/** The playhead is on `unit`: whether the app is told. A clock may round the app's own by one. */
	at(unit: number, paused: boolean): boolean {
		const arrived = this.#sent !== null && Math.abs(unit - this.#sent) <= 1;
		const other = unit !== this.#told;
		this.#told = unit;
		const tells = other && !arrived;
		// Told of a frame a film shows on the way, the app is told of the one it stops on too.
		if (arrived || tells || !paused) this.#sent = null;
		return tells;
	}
}
