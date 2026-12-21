/**
 * What a panel may ask of the dock it sits in: bring another panel in front of the person (the tree's
 * topic lists its rows in the Results panel, the graph's clip plays in the Player), and whether a panel is
 * maximized (a maximized panel stands in for the page it replaced, so it shows what that page showed).
 * What the page around the dock may ask of it too: the sidebar's rows bring a panel in front and give it the focus,
 * and the dock's menu asks the Results panel to send what it lists to a project (`askSend`), as its own control does.
 *
 * A module and not a context, because a popped-out panel is mounted in another window, outside the page's
 * component tree; the same module instance serves it. The dock attaches itself while it is mounted.
 */
import type { Id } from 'horizon-layout';
import type { PanelId } from './layout.ts';

interface Attached {
	reveal: (id: PanelId) => void;
	focus: (id: PanelId) => void;
	maximized: () => Id | undefined;
}

class DockControl {
	#attached = $state.raw<Attached | null>(null);

	/** Attach the mounted dock; returns the detach. */
	attach(dock: Attached): () => void {
		this.#attached = dock;
		return () => {
			if (this.#attached !== dock) return;
			this.#attached = null;
			// A send asked of this dock's Results is this dataset's: the next dock, another dataset's, never takes it.
			this.#sendAsked = false;
		};
	}

	/** Bring `id` in front: restore a maximized other panel, front its tab, or open it. */
	reveal(id: PanelId): void {
		this.#attached?.reveal(id);
	}

	/** Bring `id` in front and give it the focus. */
	focus(id: PanelId): void {
		this.#attached?.focus(id);
	}

	#sendAsked = $state(false);

	/** Ask the Results panel to send what it lists to a project: it is brought in front, and takes the ask once it is
	 *  mounted (`takeSend`). A panel that sits behind a tab is not mounted, so the ask waits for it. */
	askSend(): void {
		this.#sendAsked = true;
		this.reveal('results');
	}

	/** Whether a send was asked for and not yet taken, read reactively. */
	get sendAsked(): boolean {
		return this.#sendAsked;
	}

	/** Take the ask: true once per `askSend`. */
	takeSend(): boolean {
		const asked = this.#sendAsked;
		this.#sendAsked = false;
		return asked;
	}

	/** The panel maximized now, read reactively; none while no dock is mounted. */
	get maximized(): Id | undefined {
		return this.#attached?.maximized();
	}
}

export const dockControl = new DockControl();
