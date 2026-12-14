/**
 * What the browser suite asks of an editor that autosaves (the labeling canvas), in a build for the suite or for
 * development only: `hooks.client.ts` installs the hooks, and the canvas hands each of its controllers over (`track`)
 * under the same build constant, so a production build carries none of it. Shared rather than the canvas's own, since
 * the app's boot imports no Annotate code.
 *
 * - `__workbenchAutosaveNow()`: end every open editor's autosave wait now, as if it had passed, answering how many were
 *   waiting: a test drives the wait rather than sleeping through it.
 * - `__workbenchLeavingSigned()`: how many open editors hold the credentials of the save a closing page sends, signed
 *   ahead (`prepareCredentials`): a test waits for the signature rather than for a time.
 */

/** An editor whose autosave waits for quiet: `autosaveNow` ends the wait now, true when one was running. */
interface Autosaving {
	autosaveNow(): boolean;
	/** Whether the credentials of the save a closing page sends are signed and held. */
	leavingSigned(): boolean;
}

const open = new Set<Autosaving>();

/** Hand an editor to the hooks; what is returned takes it back. */
export function track(editor: Autosaving): () => void {
	open.add(editor);
	return () => open.delete(editor);
}

export function installTestHooks(): void {
	Object.assign(globalThis, {
		__workbenchAutosaveNow: () => [...open].filter((editor) => editor.autosaveNow()).length,
		__workbenchLeavingSigned: () => [...open].filter((editor) => editor.leavingSigned()).length,
	});
}
