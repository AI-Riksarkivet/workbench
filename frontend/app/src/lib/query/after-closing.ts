/**
 * What a reader chooses in a menu or a popover, done once it has closed: until then it holds the focus, and would take it
 * back from the editor a query is written in. Give the content its `onCloseAutoFocus`.
 */
export function afterClosing(): {
	choose: (act: () => void) => void;
	onCloseAutoFocus: (event: Event) => void;
} {
	let chosen: (() => void) | null = null;
	return {
		choose: (act) => (chosen = act),
		onCloseAutoFocus: (event) => {
			if (chosen === null) return;
			event.preventDefault();
			chosen();
			chosen = null;
		},
	};
}
