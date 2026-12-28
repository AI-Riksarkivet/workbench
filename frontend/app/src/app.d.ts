/// <reference types="@webgpu/types" />
// See https://svelte.dev/docs/kit/types#app.d.ts
declare global {
	namespace App {
		interface Error {
			message: string;
			/** The error page's heading and `<title>`, when the code that refused names what was refused;
			 *  absent, the page words the status. */
			title?: string;
			/** The page's own files did not come (`hooks.client.ts`): the error page offers to ask for them again. */
			unloaded?: boolean;
			/** The filter of those asked that the service refused, where it refused one. */
			filter?: { column: string; op: string; value: string | null };
		}
		interface PageState {
			/** The item the Label grid of this history entry was left at. */
			gridAt?: string;
			/** A key opened it: Back gives the grid the focus again. */
			gridLeftByKey?: boolean;
		}
	}
}

export {};
