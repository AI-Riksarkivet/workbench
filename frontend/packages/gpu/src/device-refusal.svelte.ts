/**
 * Whether a map has a GPU device to be drawn on, and where the keyboard goes as that changes: what the map says of having
 * none (`DeviceRefused.svelte`) takes the place of the controls over it, so the focus one of them had goes to its Try
 * again, and back to them once the map is drawn.
 */
import { tick } from 'svelte';

export class DeviceRefusal {
	#reason = $state<string | null>(null);
	/** What it says, while it is said. */
	said = $state<HTMLElement | null>(null);
	/** The controls it takes the place of, while they are shown. */
	controls = $state<HTMLElement | null>(null);

	/** Why there is no device; null while there is one. */
	get reason(): string | null {
		return this.#reason;
	}

	set reason(next: string | null) {
		if (next === this.#reason) return;
		// Read before the change, which takes what has the focus away with it.
		const going = next === null ? this.said : this.controls;
		const held = going?.contains(going.ownerDocument.activeElement) ?? false;
		this.#reason = next;
		if (!held) return;
		void tick().then(() =>
			(this.#reason === null ? this.controls : this.said)?.querySelector('button')?.focus(),
		);
	}
}
