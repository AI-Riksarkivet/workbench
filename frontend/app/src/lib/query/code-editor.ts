/**
 * The field a query is written in: CodeMirror, with its own undo, line numbers and long lines wrapped, and of the rest only
 * what the panel needs. The words are coloured as the viewer reads them (`./words.ts`) and what may be written at the caret
 * is listed from the dataset's own names (`./completions.ts`), so no grammar of either language is shipped.
 *
 * It is loaded with the panel's first query and never before (`./QueryEditor.svelte`).
 */
import {
	acceptCompletion,
	autocompletion,
	closeBrackets,
	closeBracketsKeymap,
	closeCompletion,
	completionStatus,
	insertBracket,
	pickedCompletion,
	selectedCompletion,
	startCompletion,
	type Completion,
	type CompletionContext,
	type CompletionResult,
} from '@codemirror/autocomplete';
import {
	defaultKeymap,
	history,
	historyField,
	historyKeymap,
	isolateHistory,
} from '@codemirror/commands';
import { EditorState, Prec, StateEffect, StateField, type Range } from '@codemirror/state';
import {
	Decoration,
	EditorView,
	keymap,
	lineNumbers,
	placeholder,
	tooltips,
	ViewPlugin,
	type DecorationSet,
	type ViewUpdate,
} from '@codemirror/view';
import type { Language, QueryPlace } from '#lib/api/query.api.ts';
import { pressed, type Shortcut } from '#lib/shell/shortcuts.svelte.ts';
import { KEYWORDS, suggestedAt, type Suggestion } from './completions.ts';
import { columnPut, type Nameable } from './scope.ts';
import { selectionOf } from './sql-text.ts';
import { wordsOf, type Word } from './words.ts';

export interface EditorOptions {
	language: Language;
	text: string;
	/** What {@link CodeEditor.close} answered of an editor of the same query. */
	kept: unknown;
	/** What a query may name now. */
	held: () => readonly Nameable[];
	/** Attributes of the field: its name, and what describes it. */
	attributes: Record<string, string>;
	placeholder: string;
	/** The key that lists what may be written at the caret. */
	names: Shortcut;
	onwrite: (text: string) => void;
}

/** The colour of a value: between the text's and the accent, each of which is read on every surface. */
const VALUE = 'text-[color-mix(in_oklab,var(--primary)_55%,var(--foreground))]';
const COLOURS = {
	comment: 'text-muted-foreground',
	keyword: 'text-primary',
	value: VALUE,
	parameter: 'bg-primary/15 rounded-xs',
} as const;
const marks = Object.fromEntries(
	Object.entries(COLOURS).map(([what, drawn]) => [what, Decoration.mark({ class: drawn })]),
) as Record<keyof typeof COLOURS, Decoration>;

/** What is coloured of a word; a name keeps the colour of the text. */
function colourOf({ kind, text, member }: Word, language: Language): Decoration | null {
	if (kind === 'comment') return marks.comment;
	if (kind === 'parameter') return marks.parameter;
	if (kind === 'string' || (kind === 'word' && /^\d/.test(text))) return marks.value;
	return kind === 'word' && !member && KEYWORDS[language].has(text.toUpperCase())
		? marks.keyword
		: null;
}

/** The words of the text in their colours: a query is short, so all of it is read at each change. */
const coloured = (language: Language) => {
	const read = (view: EditorView): DecorationSet =>
		Decoration.set(
			wordsOf(view.state.doc.toString(), language).flatMap((word): Range<Decoration>[] => {
				const colour = colourOf(word, language);
				return colour === null ? [] : [colour.range(word.start, word.end)];
			}),
		);
	return ViewPlugin.fromClass(
		class {
			decorations: DecorationSet;
			constructor(view: EditorView) {
				this.decorations = read(view);
			}
			update({ docChanged, view }: ViewUpdate): void {
				if (docChanged) this.decorations = read(view);
			}
		},
		{ decorations: (plugin) => plugin.decorations },
	);
};

const refusal = StateEffect.define<{ from: number; to: number } | null>();
const REFUSED = Decoration.mark({
	class: 'underline decoration-wavy decoration-destructive underline-offset-4',
});
/** The place a refusal points at, until the text is changed. */
const refused = StateField.define<DecorationSet>({
	create: () => Decoration.none,
	update(marked, { effects, docChanged }) {
		for (const effect of effects)
			if (effect.is(refusal))
				return effect.value === null
					? Decoration.none
					: Decoration.set([REFUSED.range(effect.value.from, effect.value.to)]);
		return docChanged ? Decoration.none : marked;
	},
	provide: (field) => EditorView.decorations.from(field),
});

/** The look of the block it stands in, and of the panels' own lists. */
const look = EditorView.theme({
	'&': { color: 'var(--foreground)', fontSize: '12px' },
	'&.cm-focused': { outline: 'none' },
	'.cm-scroller': {
		fontFamily: 'var(--font-mono)',
		lineHeight: '1.625',
		minHeight: '7rem',
		maxHeight: '16rem',
		overflow: 'auto',
	},
	'.cm-content': { padding: '6px 0', caretColor: 'var(--foreground)' },
	// Chrome writes the colour of the first word it replaces on the line itself when a whole text is replaced by dictation,
	// an input method or a tool, and the line keeps it until it is drawn again.
	'.cm-line': { padding: '0 12px 0 8px', color: 'inherit !important' },
	'.cm-gutters': {
		backgroundColor: 'transparent',
		border: 'none',
		color: 'var(--muted-foreground)',
	},
	'.cm-lineNumbers .cm-gutterElement': { minWidth: '32px', padding: '0 0 0 8px' },
	'.cm-placeholder': { color: 'var(--muted-foreground)' },
	'.cm-tooltip': {
		backgroundColor: 'var(--popover)',
		border: 'none',
		borderRadius: 'var(--radius-lg)',
		boxShadow: 'var(--shadow-float)',
		color: 'var(--popover-foreground)',
		overflow: 'hidden',
	},
	'.cm-tooltip.cm-tooltip-autocomplete > ul': {
		fontFamily: 'var(--font-mono)',
		fontSize: '12px',
		maxHeight: '15rem',
		minWidth: '16rem',
		padding: '4px',
	},
	'.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
		alignItems: 'baseline',
		borderRadius: 'var(--radius-sm)',
		display: 'flex',
		gap: '16px',
		lineHeight: '1.5',
		padding: '3px 8px',
	},
	'.cm-tooltip-autocomplete ul li[aria-selected]': {
		background: 'var(--accent)',
		color: 'var(--accent-foreground)',
	},
	'.cm-completionDetail': {
		color: 'var(--muted-foreground)',
		flex: '1',
		fontSize: '11px',
		fontStyle: 'normal',
		margin: '0',
		overflow: 'hidden',
		textAlign: 'right',
		textOverflow: 'ellipsis',
	},
});

/** Write a function, with the caret between its brackets. They are written as typing the first writes them, so that the
 *  second, typed all the same, is not there twice. */
function applyCall(view: EditorView, picked: Completion, from: number, to: number): void {
	const called = view.state.sliceDoc(to, to + 1) === '(';
	view.dispatch({
		changes: { from, to, insert: picked.label },
		selection: { anchor: from + picked.label.length + (called ? 1 : 0) },
		scrollIntoView: true,
		userEvent: 'input.complete',
		annotations: pickedCompletion.of(picked),
	});
	const { state } = view;
	if (!called)
		view.dispatch(insertBracket(state, '(') ?? state.update(state.replaceSelection('(')));
}

/** Put the list away where the option selected in it is what stands before the caret already, in any case, which neither
 *  language tells apart. */
function putAwayTaken(view: EditorView): boolean {
	const { state } = view;
	const picked = selectedCompletion(state);
	if (picked === null || picked.type === 'function') return false;
	const { head } = state.selection.main;
	const stands = state.sliceDoc(Math.max(0, head - picked.label.length), head);
	return stands.toLowerCase() === picked.label.toLowerCase() && closeCompletion(view);
}

const listed = ({ text, kind, detail }: Suggestion): Completion => ({
	label: text,
	detail,
	type: kind,
	...(kind === 'function' ? { apply: applyCall } : {}),
});

export class CodeEditor {
	readonly #view: EditorView;
	readonly #held: () => readonly Nameable[];

	constructor(
		parent: HTMLElement,
		{ language, text, kept, held, attributes, names, onwrite, ...more }: EditorOptions,
	) {
		this.#held = held;
		const offered = ({ state, pos, explicit }: CompletionContext): CompletionResult | null => {
			const found = suggestedAt(state.doc.toString(), pos, language, held(), explicit);
			return found && { from: found.from, options: found.options.map(listed), filter: false };
		};
		const extensions = [
			Prec.highest(
				EditorView.domEventHandlers({
					keydown: (event, view) => pressed(event, names) && startCompletion(view),
					// The library puts an open list away; one on its way would open over what is used next.
					blur: (_event, view) => {
						if (completionStatus(view.state) === 'pending') closeCompletion(view);
					},
				}),
			),
			// Before the list's own Enter, which would take what is written already and make no new line.
			Prec.highest(keymap.of([{ key: 'Enter', run: (view) => putAwayTaken(view) && false }])),
			history(),
			keymap.of([
				// With no list open, Tab goes on to the next control, as in any field. One opening takes no key for a moment:
				// Tab then waits for it, where Enter is the new line being typed.
				{
					key: 'Tab',
					run: (view) => acceptCompletion(view) || completionStatus(view.state) !== null,
				},
				...closeBracketsKeymap,
				...defaultKeymap,
				...historyKeymap,
			]),
			lineNumbers(),
			EditorView.lineWrapping,
			EditorView.contentAttributes.of(attributes),
			placeholder(more.placeholder),
			closeBrackets(),
			// Before a comma too, where a function is put among other columns. No quote: a name taken from the list brings
			// its own.
			EditorState.languageData.of(() => [
				{ closeBrackets: { brackets: ['(', '[', '{'], before: ')]}:;>,' } },
			]),
			autocompletion({
				override: [offered],
				icons: false,
				optionClass: ({ type }) => (type === 'word' ? COLOURS.keyword : ''),
			}),
			// In the panel's own document, and past the edges of the panel.
			tooltips({ parent: parent.ownerDocument.body }),
			coloured(language),
			refused,
			look,
			EditorView.updateListener.of(({ docChanged, state }) => {
				if (docChanged) onwrite(state.doc.toString());
			}),
		];
		const state =
			kept === null
				? EditorState.create({ doc: text, extensions })
				: EditorState.fromJSON(kept, { extensions }, { history: historyField });
		this.#view = new EditorView({ state, parent });
		this.show(text);
	}

	/** Hold `text`, which something else than the editor wrote. */
	show(text: string): void {
		if (text !== this.#view.state.doc.toString()) this.#write(text, true);
	}

	/** Write `text` in place of all that is there, or at the caret; one step back takes it away. */
	#write(text: string, whole: boolean): void {
		const { doc, selection } = this.#view.state;
		const { from, to } = whole ? { from: 0, to: doc.length } : selection.main;
		this.#view.dispatch({
			changes: { from, to, insert: text },
			selection: { anchor: from + text.length },
			scrollIntoView: true,
			userEvent: 'input',
			annotations: isolateHistory.of('full'),
		});
	}

	write(text: string): void {
		this.#write(text, true);
		this.focus();
	}

	/** Put `name` at the caret, a column as one of what it is `of`, and a space before it where it would run into a word. */
	insert(name: string, of?: Nameable): void {
		const { doc, selection } = this.#view.state;
		const { from } = selection.main;
		const put = of ? columnPut(name, of, doc.toString(), from, this.#held()) : name;
		const before = doc.sliceString(Math.max(0, from - 1), from);
		this.#write(/[\p{L}\p{N}_"`]/u.test(before) ? ` ${put}` : put, false);
		this.focus();
	}

	/** Mark the place a refusal points at, or none. */
	refuse(at: QueryPlace | null): void {
		const place = at === null ? null : selectionOf(this.#view.state.doc.toString(), at);
		// The end of the text has no character of its own: the one before it is marked.
		const marked = place && { from: place.start, to: place.end };
		if (marked && marked.from === marked.to) marked.from = Math.max(0, marked.from - 1);
		this.#view.dispatch({
			effects: refusal.of(marked && marked.from < marked.to ? marked : null),
		});
	}

	select(at: QueryPlace): void {
		const place = selectionOf(this.#view.state.doc.toString(), at);
		if (place === null) return;
		this.#view.dispatch({
			selection: { anchor: place.start, head: place.end },
			scrollIntoView: true,
		});
		this.focus();
	}

	focus(): void {
		this.#view.focus();
	}

	/** Offer nothing more until the next key, the list that is open or on its way put away. */
	rest(): void {
		closeCompletion(this.#view);
	}

	/** Take the editor off the page; answers what another of the same query goes on from. */
	close(): unknown {
		const kept: unknown = this.#view.state.toJSON({ history: historyField });
		this.#view.destroy();
		return kept;
	}
}
