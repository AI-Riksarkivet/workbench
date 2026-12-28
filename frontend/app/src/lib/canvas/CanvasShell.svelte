<script lang="ts">
	/**
	 * The labeling canvas over a task's unit: the tool bar above, the items it walks down the left, the image with its
	 * overlays in the middle and the review inspector on the right. It owns the controller and the keyboard; every child
	 * is controlled. The page remounts it per task (`{#key}`), so each item loads fresh.
	 *
	 * KEYBOARD. A tool is chosen by its hotkey or its button, and `?` lists every key. The canvas itself is one focusable
	 * region with a name: on it the arrow keys move a cursor over the image (Shift for ten times the step) and Space
	 * presses there, through the engine's own pointer path (`InteractionManager.pointerAt`). A `click` tool (select, point,
	 * a polygon's vertex) takes one Space; a `drag` tool (a box, a line, a stroke) holds the press from one Space to the
	 * next while the arrows draw it. With the pan tool the arrows move the view; `+`, `-` and `0` zoom. Enter, Escape and
	 * Backspace stay the drawing tool's (commit, cancel, undo a vertex), and every other review key works anywhere.
	 *
	 * UNSAVED WORK. Leaving the item saves it first, and stays when that save fails; closing the tab while edits are
	 * unsaved asks first. A save refused because the session ended keeps the edits in this tab (`pending.ts`) and offers
	 * to sign in again, and they are put back on the item when it opens after the sign-in.
	 */
	import { onMount, untrack } from 'svelte';
	import { beforeNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import { ResizableSplit } from '@ui-kit/core/resizable-split';
	import { cn } from '@ui-kit/core/utils';
	import { readItem } from '#lib/api/projects.api.ts';
	import { beforeSigningInAgain } from '#lib/reauth.svelte.ts';
	import type { Judgement, TaskDetail } from '#lib/api/projects.types.ts';
	import { suggestedTags } from '#lib/projects/item-columns.ts';
	import { sentence } from '#lib/projects/presentation.ts';
	import { AnnotatorController, UNSAVABLE, type CanvasSaid } from './controller.svelte.ts';
	import AnnotationSidebar from './AnnotationSidebar.svelte';
	import CanvasToolbar from './CanvasToolbar.svelte';
	import ClassificationBar from './ClassificationBar.svelte';
	import ClassPicker from './ClassPicker.svelte';
	import CornerCount from './CornerCount.svelte';
	import TaskGuide from './TaskGuide.svelte';
	import TaskPanel from './TaskPanel.svelte';
	import { panelState } from './task-panel.ts';
	import {
		ANNOTATION_KEYS,
		CURSOR_KEYS,
		REVIEW_KEYS,
		STROKE_KEYS,
		TEXT_KEYS,
		WORK_KEYS,
		canvasShortcuts,
	} from './canvas-keys.ts';
	import { controlTakes } from '@workbench/keys/owner';
	import { pressed as isKey } from '@workbench/keys';
	import { shortcuts } from '#lib/shell/shortcuts.svelte.ts';
	import TemporalCanvas from './temporal/TemporalCanvas.svelte';
	import TextCanvas from './text/TextCanvas.svelte';
	import TextLane from './text/TextLane.svelte';
	import { textLines } from '#lib/labels/spans.ts';
	import ComparePanel from './compare/ComparePanel.svelte';
	import type { CanvasMedia } from './media.ts';
	import Filmstrip from './Filmstrip.svelte';
	import ImageViewer from './ImageViewer.svelte';
	import TaskStreamNav from './TaskStreamNav.svelte';
	import ZoomControls from '@workbench/gpu/ZoomControls.svelte';
	import { dropPendingEdits, isEmpty, keepPendingEdits, keptPendingEdits } from './pending.ts';
	import { canvasSettings } from '#lib/config.ts';
	import type { StreamPosition } from './task-stream.ts';
	import { TOOL_KEYS, gestureOf, isCvTool } from './tool-defs.ts';
	import { TIME_LETTERS } from './temporal/time-keys.ts';
	import { counted } from '#lib/words.ts';

	let {
		task,
		unitKey,
		media,
		annotationsUrl,
		readOnly,
		person,
		stream,
		walk,
		exitHref,
		explore = null,
		link,
		permissions,
		instructions,
		me,
		ontaskchange,
		itemName,
		replicas = [],
		judgement = null,
		arrival = null,
		onsaid,
	}: {
		task: TaskDetail;
		/** The open unit's key path. */
		unitKey: string;
		/** What is labelled: the unit's picture, or the recording or video its unit is part of, each a signed link. */
		media: CanvasMedia;
		/** The unit's annotations door, its project, task and dataset on it. */
		annotationsUrl: string;
		/** Why this reader may not edit the item, or null when they may. */
		readOnly: string | null;
		/** Who is signed in, whose unsaved edits this tab keeps across a sign-in. */
		person: string;
		stream: StreamPosition;
		/** The items this canvas walks (the reader's claims, or a browse or a review), for the filmstrip: a page of the
		 *  walk around the open item, where it starts in the walk, its length, each item's app path and its name. */
		walk: {
			items: TaskDetail[];
			offset: number;
			total: number;
			hrefOf: (task: TaskDetail, projectId: string) => string;
			label: string;
			stripLabel: string;
			/** A browse takes no transitions: the side panel says what the item is and offers nothing. */
			browsing: boolean;
		};
		exitHref: string;
		/** The item opened in Explore, and its dataset; null where the person may not read the dataset. */
		explore?: { href: string; dataset: string } | null;
		link: (path: string) => string;
		/** The reader's permissions on the project: which of the task's transitions the side panel offers. */
		permissions: readonly string[];
		/** How the project says its items are labelled; empty where it says nothing. */
		instructions: string;
		/** Who is signed in, as the annotator names principals; null with sign-in off. */
		me: string | null;
		/** The task after a transition the side panel made. */
		ontaskchange: (task: TaskDetail) => void;
		/** What the item is called (its document and page, or its recording), for the canvas's name. */
		itemName: string;
		/** The item's other replicas (its consensus group), for comparing. */
		replicas?: readonly TaskDetail[];
		/** What the project's judge said of the item's submission, where one has read it. */
		judgement?: Judgement | null;
		/** What happened that brought the reader here (a review pass's verdict on the item before), said once on arrival. */
		arrival?: string | null;
		/** What the canvas says now (its last outcome, why it is read-only), which its page shows at its foot, in the
		 *  status bar; null once the canvas is gone. */
		onsaid: (said: CanvasSaid | null) => void;
	} = $props();

	const controller = new AnnotatorController();
	$effect(() => () => onsaid(null));
	controller.autosaveIdleMs = canvasSettings().autosaveIdleSeconds * 1000;
	// The task's captured ontology, read once with the task: the rail offers no tool the task will refuse, the inspector
	// its relations, tag choices, attributes and transcription per class; the submit still enforces it. Read untracked,
	// once: the page remounts this shell per task.
	untrack(() => controller.configure(task.ontology, task.project_id));
	controller.suggested = untrack(() => suggestedTags(task));
	// Read once: the page remounts this shell per item, and the words belong to the arrival alone.
	const arrived = untrack(() => arrival);
	if (arrived) controller.notice = { tone: 'success', text: arrived };
	// Who may edit follows the task: a claim, a submit or a review changes it while the canvas stays open.
	$effect.pre(() => {
		controller.setReadOnly(readOnly);
	});
	// Whose the item's work is to read follows the task too: a replica claimed is read, one put back is asked for no more.
	$effect.pre(() => {
		const may = task.work_readable;
		untrack(() => controller.setMayRead(may));
	});
	// Work the reader may no longer read is let go of, as a page opened now would not have it; what they had not saved
	// keeps it here, since it is nowhere else.
	$effect(() => {
		if (controller.mayRead || controller.table === null || controller.dirty || controller.saving)
			return;
		loaded = false;
		untrack(() => controller.letGoOfWork());
	});
	/** The item's work was saved elsewhere, its draft now at `revision` (null: look whether it was): the page calls it
	 *  with what the project's live feed told, and on the reader's return while that feed is stopped. */
	export function remoteChange(revision: number | null): void {
		void controller.remoteChange(revision);
	}
	const keptUnder = untrack(() => `${task.task_id}/${unitKey}`);
	// The unit the assist doors name.
	controller.unit = untrack(() => ({
		project: task.project_id,
		task: task.task_id,
		dataset: task.source.where ?? '',
		key: unitKey,
	}));
	/** The item's lines of text a span can range into, under a picture or a recording: shown when the task marks text. */
	const lane = $derived(
		media.kind !== 'text' && controller.textSpanClasses.length > 0
			? textLines(controller.rows)
			: [],
	);

	onMount(() => {
		let untrack: (() => void) | undefined;
		let gone = false;
		if (import.meta.env.DEV || import.meta.env.MODE === 'e2e') {
			void import('#lib/autosave-hooks.ts').then(({ track }) => {
				if (!gone) untrack = track(controller);
			});
		}
		return () => {
			gone = true;
			untrack?.();
			controller.stopAutosave();
		};
	});

	/** The page closing saves what is unsaved, as far as the browser carries it; not when it leaves to sign in again,
	 *  which keeps the edits for its return instead. */
	function pageHidden(): void {
		if (!leaving) void controller.saveOnLeaving({ keepalive: true });
	}

	/** The tab hidden saves what is unsaved at once (the person may not come back to it, and a tab being closed is
	 *  hidden before its `pagehide`), as a `keepalive` request so it outlives a closing page, and signs ahead the
	 *  credentials a `pagehide` that follows sends with. Coming back to it reads again rows a landed save could not. */
	function visibility(): void {
		if (document.visibilityState === 'hidden') {
			if (leaving) return;
			void controller.saveOnLeaving({ keepalive: true });
			controller.prepareLeaving();
		} else controller.returned();
	}

	// Autosave, run from here because a component has a lifecycle and the controller does not: the timer dies with
	// the canvas. A reader who may not edit gets none, and gets it once the item becomes theirs to edit.
	$effect(() => {
		if (readOnly === null) controller.startAutosave();
		else controller.stopAutosave();
	});

	// Every edit restarts the debounce (`edits`), so the autosave waits from the last one. It runs again too when whether
	// the canvas can save changes (`canSave`, read by `scheduleAutosave`): a save that settles, failed or landed, with
	// edits still unsaved arms the next autosave.
	$effect(() => {
		void controller.edits;
		controller.scheduleAutosave();
	});

	// A save that lands drops what a sign-in kept: the edits are on the server now.
	controller.onSaved = () => dropPendingEdits(person, keptUnder);
	// A save whose proposals the project's automatic acceptance took moved the item out of the person's hands (ADR 0031):
	// the page reads it again, as after a transition the side panel made.
	controller.onLeftHands = () => {
		void readItem(task.project_id, task.task_id).then((next) => {
			if (next) ontaskchange(next);
		});
	};

	/** Whether edits kept across a sign-in wait for the item to take edits again. */
	let keptWaiting = $state(false);
	let loaded = false;

	/** Put back the edits kept across a sign-in, once the canvas is loaded and takes edits; said, whatever became of them.
	 *  Put back, they are no longer kept: what is still unsaved is on screen, and kept again by the next sign-in. */
	function putBackKept(): void {
		const kept = keptPendingEdits(person, keptUnder);
		if (kept === null) return;
		if (kept === 'lost') {
			dropPendingEdits(person, keptUnder);
			controller.notice = {
				tone: 'error',
				text: 'Your unsaved edits could not be kept while you signed in again: this tab had no room to keep them.',
			};
			return;
		}
		if (controller.readOnly !== null) {
			if (!keptWaiting)
				controller.notice = {
					tone: 'error',
					text: `Your unsaved edits from before you signed in again are kept, and put back once this item takes your edits. ${controller.readOnly}`,
				};
			keptWaiting = true;
			return;
		}
		keptWaiting = false;
		dropPendingEdits(person, keptUnder);
		if (isEmpty(kept)) return;
		// Put on the rows as read now: a save that landed meanwhile (the page's own as it closed, `saveOnLeaving`) has
		// made some of them already.
		const { restored, lost } = controller.restorePending(kept);
		if (lost)
			controller.notice = {
				tone: 'error',
				text: restored
					? `Your unsaved edits are back. Save to keep them. ${lost}`
					: `Your unsaved edits from before you signed in again were not put back. ${lost}`,
				of: restored ? 'save' : undefined,
			};
		else if (restored)
			controller.notice = {
				tone: 'success',
				text: 'Your unsaved edits are back. Save to keep them.',
				of: 'save',
			};
	}

	function onLoaded(): void {
		loaded = true;
		readUnder = standing;
		askedAs = person;
		putBackKept();
	}

	// Kept edits that waited for the item to take edits (claimed, or taken up for review) are put back once it does.
	$effect(() => {
		if (keptWaiting && loaded && controller.readOnly === null) untrack(putBackKept);
	});

	// Kept under a person the page did not know yet when the item loaded: asked for once it does.
	let askedAs: string | null = null;
	$effect(() => {
		const known = person;
		if (askedAs !== null && askedAs !== known) {
			askedAs = known;
			untrack(putBackKept);
		}
	});

	// Signing in again (the shell's one prompt, `#lib/reauth.svelte.ts`) keeps the unsaved edits for after the round
	// trip, so leaving for the issuer asks nothing.
	$effect(() =>
		beforeSigningInAgain(() => {
			keepPendingEdits(person, keptUnder, controller.pendingEdits());
			leaving = true;
		}),
	);

	// Leaving the item saves it first, and a save that fails keeps the person here with the reason on screen. A tab
	// closing (`leave`) cannot wait for a save, so the browser asks instead.
	let leaving = false;
	/** Whether the person was told, on trying to leave, that their unsaved edits cannot be saved: the next try leaves. */
	let discardSaid = false;
	beforeNavigate((navigation) => {
		if (leaving || !controller.dirty) return;
		if (controller.readOnly !== null) {
			// The item stopped taking edits under unsaved ones (`setReadOnly`), so no save can keep them. They are never
			// dropped without a word: a closing tab makes the browser ask, and a navigation is stopped once to say so.
			if (navigation.type === 'leave') return navigation.cancel();
			if (discardSaid) return;
			discardSaid = true;
			navigation.cancel();
			controller.notice = {
				tone: 'error',
				text: `${UNSAVABLE} Leave again to discard them.`,
				of: 'save',
			};
			return;
		}
		navigation.cancel();
		if (navigation.type === 'leave' || !navigation.to) return;
		const to = navigation.to.url;
		void (async () => {
			await controller.save();
			if (controller.dirty) {
				controller.notice = {
					tone: 'error',
					text: `${sentence(controller.saveError ?? 'The edits were not saved')}: they are still here, so you stayed on this item.`,
					of: 'save',
				};
				return;
			}
			leaving = true;
			try {
				// oxlint-disable-next-line svelte/no-navigation-without-resolve -- the destination of a navigation already under way
				await goto(to);
			} catch {
				// SvelteKit rejects a `goto` another navigation overtook ("navigation aborted"): that later one is where
				// the person is going, so this one has nothing left to do.
			}
		})();
	});

	// Ready for a person's input: the picture fitted, the annotations drawn and the controller attached. Until then the
	// region says it is busy.
	const ready = $derived(controller.opening === 'loaded');
	let failure = $state('');
	let refusal = $state<string | null>(null);

	// The item's state and holder are what a transition changes, so a read that failed is made again, with the viewer
	// anew, once either differs from what it was read under; one that failed under the same standing stays failed. Only
	// an item never loaded here is read anew: one that loaded and failed later (its picture read again) holds the
	// person's work, which a remount would drop.
	const standing = $derived(`${task.state}\u0000${task.assignee ?? ''}`);
	let readUnder = untrack(() => standing);
	/** The viewer's mount: a new one reads the item's media and annotations again. */
	let reading = $state(0);
	$effect(() => {
		if (controller.opening !== 'failed' || standing === readUnder) return;
		if (loaded || controller.dirty || !controller.mayRead) return;
		readUnder = standing;
		controller.opening = 'loading';
		failure = '';
		refusal = null;
		untrack(() => (reading += 1));
	});
	const count = $derived(controller.rows.length);
	/** How many annotations the picture holds, and how many of them it leaves out (`hiddenShapes`), over its corner: plain
	 *  counts, never a sentence (the work's state and the canvas's outcomes are the status bar's). */
	const countText = $derived.by(() => {
		if (controller.opening === 'loading') return 'Loading…';
		const hidden = controller.hiddenShapes.size;
		return `${counted(count, 'annotation')}${hidden > 0 ? ` · ${hidden} hidden` : ''}`;
	});

	const claimOffered = $derived(
		!walk.browsing && task.legal_events.some((e) => e.event === 'claim'),
	);
	$effect(() =>
		onsaid({
			notice: controller.notice,
			// An item the reader can claim is said by the side panel, beside its Claim button.
			readOnly: claimOffered ? null : controller.readOnly,
			save: controller.saveSaid,
			announce: controller.announce,
			failure: controller.opening === 'failed' ? failure : null,
		}),
	);

	// The sheet of shortcuts lists the canvas's keys while it is open.
	$effect(() =>
		shortcuts.offer(() =>
			canvasShortcuts({
				kind: media.kind,
				text: media.kind === 'text' || lane.length > 0,
				regions: controller.regionKeys,
				edits: controller.canEditTime,
				reviewing: task.state === 'in_review',
				tools: controller,
			}),
		),
	);

	// ── the keyboard's cursor, in image space ──
	let cursor = $state<{ x: number; y: number } | null>(null);
	let pressed = $state(false);
	let focused = $state(false);
	/** Whether the keyboard drives the canvas now, so its cursor is drawn: from a focus the keyboard brought (Tab), an
	 *  arrow or a Space, until a pointer presses on the canvas or the focus leaves it. A canvas focused by a click, or
	 *  given the focus back after a tool was chosen, shows no cursor nobody is using. */
	let keyboarding = $state(false);

	const cursorOnScreen = $derived.by(() => {
		void controller.viewport;
		const ctx = controller.ctx;
		if (!cursor || !ctx) return null;
		return ctx.interaction.worldToScreen(cursor.x, cursor.y);
	});

	/** Whether the keyboard drove the canvas when it last lost the focus: `refocus` hands the focus back as it was, which
	 *  `:focus-visible` cannot tell (after a key in the picker it is on for any focus a script gives). */
	let keyboardedBefore = false;
	/** Set by `refocus` for the focus it gives: whether that focus is the keyboard's. */
	let returning: boolean | null = null;

	function onCanvasFocus(e: FocusEvent): void {
		focused = true;
		if (returning !== null) keyboarding = returning;
		else if (e.currentTarget instanceof HTMLElement && e.currentTarget.matches(':focus-visible'))
			keyboarding = true;
		returning = null;
		const image = controller.ctx?.image;
		if (cursor === null && image) cursor = { x: image.imageWidth / 2, y: image.imageHeight / 2 };
	}

	function onCanvasBlur(): void {
		focused = false;
		keyboardedBefore = keyboarding;
		keyboarding = false;
		// A press does not outlive the focus that made it.
		if (pressed && cursor) controller.ctx?.interaction.pointerAt('up', cursor.x, cursor.y);
		pressed = false;
	}

	const ARROWS: Record<string, [number, number]> = {
		ArrowLeft: [-1, 0],
		ArrowRight: [1, 0],
		ArrowUp: [0, -1],
		ArrowDown: [0, 1],
	};

	function onCanvasKeydown(e: KeyboardEvent): void {
		const ctx = controller.ctx;
		if (!ctx || e.ctrlKey || e.metaKey || e.altKey) return;
		const { image, interaction } = ctx;
		const arrow = ARROWS[e.key];
		const gesture = gestureOf(controller.activeTool);
		if (arrow) {
			e.preventDefault();
			e.stopPropagation();
			const times = e.shiftKey ? 10 : 1;
			if (gesture === 'view') {
				image.panBy(-arrow[0] * 20 * times, -arrow[1] * 20 * times);
				return;
			}
			const step = Math.max(1, Math.round(Math.max(image.imageWidth, image.imageHeight) / 100));
			const at = cursor ?? { x: image.imageWidth / 2, y: image.imageHeight / 2 };
			const next = {
				x: Math.min(Math.max(at.x + arrow[0] * step * times, 0), image.imageWidth),
				y: Math.min(Math.max(at.y + arrow[1] * step * times, 0), image.imageHeight),
			};
			cursor = next;
			keyboarding = true;
			if (pressed) interaction.pointerAt('move', next.x, next.y);
			return;
		}
		if (isKey(e, CURSOR_KEYS.press)) {
			e.preventDefault();
			e.stopPropagation();
			if (!cursor || gesture === 'view') return;
			keyboarding = true;
			if (gesture === 'click') {
				interaction.pointerAt('down', cursor.x, cursor.y);
				interaction.pointerAt('up', cursor.x, cursor.y);
			} else if (!pressed) {
				interaction.pointerAt('down', cursor.x, cursor.y);
				pressed = true;
			} else {
				interaction.pointerAt('up', cursor.x, cursor.y);
				pressed = false;
			}
			return;
		}
		if (isKey(e, STROKE_KEYS.cancel) && pressed) {
			// Cancel the held gesture: the tool's own Escape drops it, a press still a click picks nothing, and the press is
			// let go.
			controller.ctx?.interaction.giveUpClick();
			pressed = false;
			return;
		}
		if (isKey(e, CURSOR_KEYS.zoomIn)) {
			e.stopPropagation();
			controller.zoomIn();
		} else if (isKey(e, CURSOR_KEYS.zoomOut)) {
			e.stopPropagation();
			controller.zoomOut();
		} else if (isKey(e, CURSOR_KEYS.fit)) {
			e.stopPropagation();
			controller.resetView();
		}
	}

	/** Where the class picker opens: by the region it labels, on the screen as the view is now. */
	const pickerAnchor = $derived(
		controller.picker ? controller.screenBoxOf(controller.picker.index) : null,
	);
	let regionEl = $state<HTMLDivElement | null>(null);
	/** Back to the canvas once the picker closes, so the next key draws or moves rather than going nowhere. */
	function refocus(): void {
		returning = keyboardedBefore;
		// The image canvas's region, or on a recording or a video the temporal canvas, whose keys play and step.
		(
			regionEl ??
			viewerEl?.querySelector<HTMLElement>(
				'[data-testid="temporal-canvas"], [data-testid="text-canvas"]',
			)
		)?.focus();
		// The focus event ran inside `focus()`; a canvas that was focused already, or another, took none.
		returning = null;
	}
	let viewerEl = $state<HTMLDivElement | null>(null);

	const keyHelp = $derived(
		gestureOf(controller.activeTool) === 'view'
			? 'Arrow keys move the view. Plus, minus and 0 zoom.'
			: gestureOf(controller.activeTool) === 'drag'
				? 'Arrow keys move the cursor; Space starts the stroke, the arrows draw it, Space ends it. Escape cancels.'
				: 'Arrow keys move the cursor; Space presses there. Enter finishes a polygon, Escape cancels.',
	);

	/** Whether the key pressed is a control's or of what stands open, judged as it comes down: an Escape has closed what was
	 *  open by the time it is answered here. */
	let taken = false;

	function onKeydown(e: KeyboardEvent): void {
		const el = e.target as HTMLElement | null;
		// Ctrl+S saves from anywhere on the page, a transcription being typed included; every other key in a field is
		// the field's (its own undo, its letters).
		if (isKey(e, WORK_KEYS.save)) {
			e.preventDefault();
			void controller.save();
			return;
		}
		// Nothing under the open sheet of shortcuts acts on a key read there.
		if (shortcuts.open) return;
		if (taken) return;
		// Escape lets go of text selected in a line too, so no later class key makes a span of it.
		if (isKey(e, ANNOTATION_KEYS.letGo)) {
			controller.textSelection = null;
			window.getSelection()?.removeAllRanges();
		}
		const k = e.key.toLowerCase();
		// Shift+A, Shift+F and Shift+R judge the whole item (the side panel's review keys, `REVIEW_KEYS`), not one annotation.
		if (Object.values(REVIEW_KEYS).some((key) => isKey(e, key))) return;
		// Alt+A and Alt+R keep and remove every proposal of the item, A's and R's own verdict made on all of them at once.
		// Read from the physical key, so they hold where Alt makes a letter of its own (macOS) and on any layout.
		if (!e.shiftKey && isKey(e, ANNOTATION_KEYS.keepAll)) {
			e.preventDefault();
			controller.keepAllProposals();
			return;
		}
		if (!e.shiftKey && isKey(e, ANNOTATION_KEYS.removeAll)) {
			e.preventDefault();
			controller.removeAllProposals();
			return;
		}
		if (e.ctrlKey || e.metaKey) {
			// Redo first: its press is undo's with Shift.
			if (isKey(e, WORK_KEYS.redo)) {
				e.preventDefault();
				controller.redo();
			} else if (isKey(e, WORK_KEYS.undo)) {
				e.preventDefault();
				controller.undo();
			}
			return;
		}
		// An open class picker takes the keys, even one pressed before its field had the focus.
		if (controller.picker) {
			if (controller.pickerKey(e.key)) {
				e.preventDefault();
				if (!controller.picker) refocus();
			}
			return;
		}
		// The digits pick a class: the selection's, or the next region's when nothing is selected; C opens the picker on
		// the selection.
		if (
			/^[1-9]$/.test(e.key) &&
			isKey(e, ANNOTATION_KEYS.classes) &&
			controller.classByKey(e.key)
		) {
			e.preventDefault();
			return;
		}
		if (isKey(e, ANNOTATION_KEYS.picker) && controller.selectedIndex !== null) {
			e.preventDefault();
			controller.openPicker(controller.selectedIndex, 'relabel');
			return;
		}
		// A selected text span: Alt+←/→ move its end, Alt+Shift+←/→ its start, a character at a time.
		if (
			(isKey(e, TEXT_KEYS.spanStart) || isKey(e, TEXT_KEYS.spanEnd)) &&
			controller.nudgeSpan(e.shiftKey ? 'start' : 'end', e.key === 'ArrowLeft' ? -1 : 1)
		) {
			e.preventDefault();
			return;
		}
		// Text selected in a line: Enter makes a span of it and opens the class picker.
		if (isKey(e, TEXT_KEYS.mark) && controller.textSelection !== null && controller.editing) {
			const chosen = controller.textSelection;
			controller.textSelection = null;
			window.getSelection()?.removeAllRanges();
			e.preventDefault();
			controller.addTextSpan(chosen.line, chosen.start, chosen.end);
			return;
		}
		// An item with time: its keys play, step and edit from wherever the focus is on the page, and a letter it takes is
		// not also a tool's. A focused button keeps its own Space and Enter.
		const pressesButton =
			(e.key === ' ' || e.key === 'Enter') &&
			el !== null &&
			(el.tagName === 'BUTTON' || el.tagName === 'SELECT' || el.tagName === 'A');
		if (controller.timeKeys && !pressesButton && controller.timeKeys(e)) return;
		if (controller.timeKeys && TIME_LETTERS.has(k)) return;
		const tool = TOOL_KEYS[k];
		if (tool) {
			// A drawing hotkey needs a live engine; a phantom tool with no canvas behind it would swallow the review keys.
			const spatialTool = tool !== 'select' && tool !== 'pan';
			if (
				(controller.canDraw || !spatialTool) &&
				(!spatialTool || controller.ctx !== null) &&
				(!isCvTool(tool) || controller.cvCapable)
			) {
				controller.setTool(tool);
			}
			return;
		}
		// While a DRAWING tool is active, Enter, Escape and Backspace are the tool's (commit, cancel, undo a vertex), not
		// the review keys'; a focused button keeps its own Enter.
		const drawingActive =
			controller.ctx !== null &&
			controller.canDraw &&
			controller.activeTool !== 'select' &&
			controller.activeTool !== 'pan';
		const focusable =
			el && (el.tagName === 'BUTTON' || el.tagName === 'SELECT' || el.tagName === 'A');
		if (drawingActive && !focusable && Object.values(STROKE_KEYS).some((key) => isKey(e, key))) {
			e.preventDefault();
			controller.forwardToolKey(e.key);
			return;
		}
		if (focusable && (e.key === 'Enter' || e.key === ' ')) return;
		if (isKey(e, ANNOTATION_KEYS.keep)) {
			controller.acceptAndAdvance('accepted');
		} else if (isKey(e, ANNOTATION_KEYS.reject)) {
			controller.acceptAndAdvance('rejected');
		} else if (isKey(e, ANNOTATION_KEYS.next)) {
			e.preventDefault();
			controller.next();
		} else if (isKey(e, ANNOTATION_KEYS.previous)) {
			e.preventDefault();
			controller.prev();
		} else if (isKey(e, ANNOTATION_KEYS.remove)) {
			controller.deleteSelected();
		} else if (isKey(e, ANNOTATION_KEYS.polygon)) {
			controller.convertToPolygon();
		} else if (isKey(e, ANNOTATION_KEYS.letGo)) {
			controller.select(null);
		}
	}
</script>

<svelte:window
	onkeydowncapture={(e) => (taken = controlTakes(e, controller.picker !== null))}
	onkeydown={onKeydown}
	onfocus={() => controller.returned()}
	onpagehide={pageHidden}
/>
<svelte:document onvisibilitychange={visibility} />

{#snippet viewer()}
	<div class="flex h-full w-full flex-col" bind:this={viewerEl}>
		<ClassificationBar {controller} />
		<div class="relative min-h-0 w-full flex-1">
			{#key reading}
				{#if media.kind === 'text'}
					<TextCanvas
						{controller}
						{annotationsUrl}
						documentText={media.text}
						why={media.why}
						{itemName}
						onload={() => {
							controller.opening = 'loaded';
							onLoaded();
						}}
						onerror={(message, code) => {
							controller.opening = 'failed';
							failure = message;
							if (code === 422) refusal = message;
						}}
					/>
				{:else if media.kind !== 'image'}
					<TemporalCanvas
						{controller}
						kind={media.kind}
						mediaUrl={media.url}
						renewMedia={media.renew}
						currentMedia={media.current}
						mediaDueIn={media.dueIn}
						{annotationsUrl}
						dataset={media.dataset}
						docId={media.docId}
						parts={media.parts}
						turns={media.turns}
						focus={media.focus}
						{itemName}
						onload={() => {
							controller.opening = 'loaded';
							onLoaded();
						}}
						onerror={(message, code) => {
							controller.opening = 'failed';
							failure = message;
							if (code === 422) refusal = message;
						}}
					/>
				{:else}
					<!-- The canvas region: focusable, named, and described by what its keys do. The shapes on it are also reached
			     as rows of the review list beside it. `application` is the WAI-ARIA role of a widget that takes its own
			     keys, which Svelte's a11y check counts as non-interactive. -->
					<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
					<!-- The focus ring is drawn on a layer over the picture: a ring on the region itself is painted under its
				     canvas, and showed only where the picture left the canvas clear. -->
					<div
						class="after:ring-ring absolute inset-0 outline-none after:pointer-events-none after:absolute after:inset-0 after:z-10 after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-inset"
						bind:this={regionEl}
						role="application"
						aria-label={`Labeling canvas: ${itemName}`}
						aria-describedby="canvas-keys"
						aria-roledescription="drawing canvas"
						tabindex="0"
						data-testid="canvas-region"
						aria-busy={!ready && !controller.withheld}
						data-ready={ready ? 'true' : 'false'}
						data-pressed={pressed ? 'true' : 'false'}
						onfocus={onCanvasFocus}
						onblur={onCanvasBlur}
						onpointerdowncapture={() => (keyboarding = false)}
						onkeydown={onCanvasKeydown}
					>
						<ImageViewer
							imageUrl={media.url}
							{annotationsUrl}
							{controller}
							onload={() => {
								controller.opening = 'loaded';
								onLoaded();
							}}
							onerror={(message, code) => {
								controller.opening = 'failed';
								failure = message;
								if (code === 422) refusal = message;
							}}
						/>
						{#if focused && keyboarding && cursorOnScreen}
							<span
								class={cn(
									'pointer-events-none absolute z-10 size-5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2',
									pressed ? 'border-primary bg-primary/30' : 'border-primary',
								)}
								style:left={`${cursorOnScreen.x}px`}
								style:top={`${cursorOnScreen.y}px`}
								data-testid="canvas-cursor"
							></span>
						{/if}
					</div>
					<p id="canvas-keys" class="sr-only">{keyHelp}</p>
				{/if}
			{/key}
			{#if refusal}
				<div
					class="bg-background/95 absolute inset-0 z-20 flex flex-col items-center justify-center gap-1 p-6 text-center text-sm"
					data-testid="canvas-refusal"
				>
					<p>This item cannot be opened on the canvas.</p>
					<p class="text-muted-foreground break-words">{refusal}</p>
				</div>
			{/if}
			{#if pickerAnchor}
				<ClassPicker {controller} anchor={pickerAnchor} onclose={refocus} />
			{/if}
			{#if media.kind === 'image' && controller.opening !== 'failed' && !controller.withheld}
				<CornerCount text={countText} data-testid="annotate-count" />
			{/if}
			<TaskStreamNav {stream} label={walk.label} />
			{#if media.kind === 'image'}
				<ZoomControls target={controller} />
			{/if}
		</div>
		{#if lane.length > 0}
			<TextLane {controller} lines={lane} />
		{/if}
	</div>
{/snippet}

{#snippet taskPanel()}
	<TaskPanel
		{controller}
		{task}
		{itemName}
		{permissions}
		{me}
		browsing={walk.browsing}
		{judgement}
		{explore}
		onchanged={ontaskchange}
	/>
{/snippet}

{#snippet guide()}
	<TaskGuide
		class=""
		classes={controller.classDefs}
		colours={controller.classColour}
		{instructions}
		project={task.project_id}
		{me}
		labeling={panelState(task, permissions, me, { browsing: walk.browsing }).mode === 'annotating'}
	/>
	<!-- Another replica's work is offered only to someone who may review the item: the replicas are independent until
	     then (`require_work_readable`). -->
	<ComparePanel {controller} replicas={permissions.includes('can_review') ? replicas : []} />
{/snippet}

<div class="flex min-h-0 w-full min-w-0 flex-1 flex-col">
	<CanvasToolbar {controller} {exitHref} onhelp={() => shortcuts.show()} kind={media.kind} />

	<div class="flex min-h-0 flex-1">
		<Filmstrip
			items={walk.items}
			activeTaskId={task.task_id}
			projectId={task.project_id}
			{link}
			hrefOf={walk.hrefOf}
			offset={walk.offset}
			total={walk.total}
			label={walk.stripLabel}
		/>
		<div class="min-w-0 flex-1">
			<ResizableSplit storageKey="workbench-canvas" initial={0.72} minLeft={420} minRight={320}>
				{#snippet left()}
					{@render viewer()}
				{/snippet}
				{#snippet right()}
					<AnnotationSidebar {controller} people={task.people} head={taskPanel} {guide} />
				{/snippet}
			</ResizableSplit>
		</div>
	</div>
</div>
