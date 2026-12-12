import type { Application } from 'pixi.js';
import type { FrameMeter } from '#lib/gpu/frame.ts';
import type { FrameEvents, PictureStage } from './picture.ts';

/** The part of the picture the view shows, in image pixels. */
export interface ViewportBounds {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** The picture's bytes at `url`. A refusal is said in the server's own words (its status and `detail`), and a
 *  request that never got an answer says so plainly rather than inventing a cause. */
async function fetchPicture(url: string): Promise<Blob> {
	let res: Response;
	try {
		res = await fetch(url);
	} catch {
		throw new Error(`Failed to load image: ${url}`);
	}
	if (!res.ok) {
		const body = (await res.json().catch(() => null)) as { detail?: unknown } | null;
		const detail = typeof body?.detail === 'string' ? body.detail : res.statusText;
		throw new Error(`${res.status} ${detail} — ${url}`);
	}
	return res.blob();
}

/**
 * The image stage's view and its gestures: the picture (`picture.ts`, the workbench's own renderer on the app's device)
 * loaded, fitted to the view, zoomed and panned; and the pixi stage of the
 * labels above it (`app`), whose canvas takes the pointer and whose stage follows the same view. It knows nothing of
 * what is drawn over the picture; a layer that draws in image space reads the view through `onViewportChange`.
 *
 * Every frame of the stage is drawn by the picture stage (`PictureStage.draw`): its pass, then the labels' pixi render
 * as a layer of it, in the same task.
 */
export class ImagePlugin {
	private app: Application;
	readonly picture: PictureStage;
	private dragging = false;
	private lastX = 0;
	private lastY = 0;
	/** Pointer id captured for the active pan drag, or null when not panning */
	private panPointerId: number | null = null;
	/** The touch points down on the canvas, for a two-finger pinch. */
	private touches = new Map<number, { x: number; y: number }>();
	/** The distance between the two touch points at the pinch's last step. */
	private pinchDistance = 0;
	/** Whether a picture or a video's frame is shown. */
	private shown = false;

	zoom = 1;
	panX = 0;
	panY = 0;
	imageWidth = 0;
	imageHeight = 0;
	/** The loaded still image (null for video-frame backdrops) — the pixel source the
	 *  magnetic tool reads for corner detection. */
	private _imageElement: HTMLImageElement | null = null;

	onViewportChange?: (bounds: ViewportBounds) => void;
	/** The performance readout's meter (`#lib/gpu/frame.ts`): a redraw of the stage is timed from its top. Null while the
	 *  readout is off, which adds nothing. */
	meter: FrameMeter | null = null;
	/** Called with the canvas's size each time the picture is fitted to it. */
	onFit?: (width: number, height: number) => void;
	canPan?: () => boolean;

	constructor(app: Application, picture: PictureStage) {
		this.app = app;
		this.picture = picture;
		// GPU-accelerated transforms for the viewport container
		app.stage.isRenderGroup = true;
		this.setupEvents();
	}

	/** Counts the loads begun: a load that a later one overtook while its picture was in flight is dropped. */
	private loadSeq = 0;

	/** Load the picture at `url` and show it, fitted: resolves once it is drawn. Its size is read from the loaded `<img>`
	 *  before any texture is made (`PictureStage.showStill`). */
	async load(url: string): Promise<void> {
		const seq = ++this.loadSeq;
		// The bytes are fetched, not handed to an `<img>` by URL: the picture's texture is decoded from them by
		// `createImageBitmap` off the main thread (`picture.ts`), and the `<img>` (its size, and the magnetic tool's
		// pixel source) reads the same bytes, so the picture is downloaded once.
		const bytes = await fetchPicture(url);
		if (seq !== this.loadSeq) return;
		const img = new Image();
		const local = URL.createObjectURL(bytes);
		try {
			await new Promise<void>((resolve, reject) => {
				img.onload = () => resolve();
				// The server answered, so a failure here is the decode: the bytes are not a picture the browser reads.
				// Naming the content type makes that actionable (an HTML error page and a truncated TIFF both fail
				// here, and they need different fixes).
				img.onerror = () =>
					reject(
						new Error(
							`image could not be decoded (server sent ${bytes.type || 'no content-type'}): ${url}`,
						),
					);
				img.src = local;
			});
		} finally {
			// A loaded `<img>` keeps its pixels when its address is released.
			URL.revokeObjectURL(local);
		}
		if (seq !== this.loadSeq) return;
		this.stopVideo();
		await this.picture.showStill(img, bytes, () => seq === this.loadSeq);
		if (seq !== this.loadSeq) return;
		this.shown = true;
		this.imageWidth = img.naturalWidth;
		this.imageHeight = img.naturalHeight;
		this._imageElement = img;
		this.fitToViewport();
	}

	/** Stop following a video's own events (`attachVideo`). */
	private stopVideo(): void {
		this.stopFrameEvents?.();
		this.stopFrameEvents = null;
		this.video = null;
	}

	/** The loaded still image, or null when the backdrop is a video frame. */
	get imageElement(): HTMLImageElement | null {
		return this._imageElement;
	}

	/** The video drawn as the picture, when the stage shows one. */
	private video: HTMLVideoElement | null = null;

	/** Stops the element's events that show its first frame (`attachVideo`). */
	private stopFrameEvents: (() => void) | null = null;

	/**
	 * Show a video as the picture: each frame it presents is copied into the picture's texture
	 * (`PictureStage.copyVideoFrame`), so zoom, pan, the sliders and every layer over the stage work on the frame as on a
	 * still. The element is the holder's and outlives this stage (a new link to the same video, a stage mounted again):
	 * nothing here pauses or empties it. The stage draws on demand: the holder calls `showVideoFrame` for each frame it
	 * presents (`requestVideoFrameCallback`) and after each seek. Resolves once the element's metadata is read.
	 *
	 * Nothing is drawn until the element has a frame of its own size: an element with no current frame (metadata only,
	 * between sources, or no video track) is a copy the GPU refuses. Its first frame is shown from the holder's call or
	 * from the element's own `loadeddata` and `resize`.
	 */
	async attachVideo(video: HTMLVideoElement): Promise<void> {
		const seq = ++this.loadSeq;
		if (video.readyState < HTMLMediaElement.HAVE_METADATA) {
			await new Promise<void>((resolve, reject) => {
				const done = () => {
					video.removeEventListener('loadedmetadata', done);
					video.removeEventListener('error', fail);
					resolve();
				};
				const fail = () => {
					video.removeEventListener('loadedmetadata', done);
					video.removeEventListener('error', fail);
					reject(
						new Error(
							`the video could not be read (${video.error?.message || `code ${video.error?.code ?? '?'}`})`,
						),
					);
				};
				video.addEventListener('loadedmetadata', done);
				video.addEventListener('error', fail);
			});
		}
		if (seq !== this.loadSeq) return;
		this.stopVideo();
		this.picture.attachVideo(video);
		this.shown = false;
		this.video = video;
		this.imageWidth = video.videoWidth;
		this.imageHeight = video.videoHeight;
		this._imageElement = null; // a video frame: the corner tools' still-image source does not apply
		const show = (): void => this.showVideoFrame();
		video.addEventListener('loadeddata', show);
		video.addEventListener('resize', show);
		this.stopFrameEvents = () => {
			video.removeEventListener('loadeddata', show);
			video.removeEventListener('resize', show);
		};
		this.showVideoFrame();
	}

	/**
	 * Show a film's decoded frames as the picture, each `width` × `height` (`PictureStage.attachFrames`), the holder told
	 * of the device by `events`: it draws each one through `showFrame` once it has chosen its slot
	 * (`picture.showFrameSlot`). The function returned lets the film go.
	 */
	attachFrames(width: number, height: number, events: FrameEvents): () => void {
		++this.loadSeq;
		this.stopVideo();
		const detach = this.picture.attachFrames(width, height, events);
		this.shown = true;
		this.imageWidth = width;
		this.imageHeight = height;
		this._imageElement = null;
		if (!this.viewMoved) this.fit();
		this.placeView();
		return detach;
	}

	/**
	 * Draw the stage with the film's frame its holder chose, and `over` (the shapes at that frame's time) run with the
	 * labels' renders held, so the frame and everything it changed are ONE frame of the stage (as `showVideoFrame`).
	 */
	showFrame(over?: () => void): void {
		this.meter?.begin();
		this.placeView();
		if (over) this.withRendersHeld(over);
		this.picture.draw();
	}

	/**
	 * Copy the video's current frame into the picture's texture and draw the stage; nothing while the element has no
	 * frame, and the frame shown last stays.
	 *
	 * `over` is what the holder draws over the frame at that frame's time (a labeling layer's shapes at the playhead).
	 * It runs after the copy with the labels' renders held, and the frame and everything it changed are drawn in ONE
	 * frame of the stage: a layer renders whenever it changes, and each of those renders alone would draw the labels
	 * once more per presented frame.
	 */
	showVideoFrame(over?: () => void): void {
		const meter = this.meter;
		meter?.begin();
		const copied = this.video ? this.picture.copyVideoFrame() : null;
		if (!copied) {
			meter?.abandon();
			over?.();
			return;
		}
		if (copied.width !== this.imageWidth || copied.height !== this.imageHeight || !this.shown) {
			this.imageWidth = copied.width;
			this.imageHeight = copied.height;
			this.shown = true;
			if (!this.viewMoved) this.fit();
		}
		this.placeView();
		if (over) this.withRendersHeld(over);
		this.picture.draw();
	}

	/** Run `work` with the labels' `render` answering nothing: whoever called it renders once when `work` is done. The
	 *  stand-in is the app's own property over its class's method, and is taken off again whatever `work` does. */
	private withRendersHeld(work: () => void): void {
		const app = this.app;
		app.render = () => {};
		try {
			work();
		} finally {
			Reflect.deleteProperty(app, 'render');
		}
	}

	/** True once the person zoomed or panned away from the fit: a resize then keeps their view instead of refitting. */
	viewMoved = false;

	/** The margin, in CSS pixels, a fitted picture keeps from each edge of the view. */
	fitPadding = 0;
	/** More margin below, in CSS pixels, where controls float over the bottom of the view. */
	fitBottom = 0;

	fitToViewport(): void {
		if (!this.shown) return;
		this.fit();
		this.applyTransform();
	}

	/** Fit the picture to the view, drawing nothing: the caller draws. */
	private fit(): void {
		this.viewMoved = false;

		const vw = this.app.screen.width;
		const vh = this.app.screen.height;
		const pad = Math.min(this.fitPadding, vw / 4, vh / 4);
		const below = Math.min(this.fitBottom, vh / 4);
		const width = vw - 2 * pad;
		const height = vh - 2 * pad - below;
		const scale = Math.min(width / this.imageWidth, height / this.imageHeight);

		this.zoom = scale;
		this.panX = pad + (width - this.imageWidth * scale) / 2;
		this.panY = pad + (height - this.imageHeight * scale) / 2;
		this.onFit?.(vw, vh);
	}

	getViewportBounds(): ViewportBounds {
		const vw = this.app.screen.width;
		const vh = this.app.screen.height;
		return {
			x: -this.panX / this.zoom,
			y: -this.panY / this.zoom,
			width: vw / this.zoom,
			height: vh / this.zoom,
		};
	}

	destroy(): void {
		this.removeEvents();
		this.stopVideo();
	}

	/** Put the view on the labels' pixi stage and on the picture, and tell the layers. */
	private placeView(): void {
		const stage = this.app.stage;
		stage.scale.set(this.zoom);
		stage.position.set(this.panX, this.panY);
		this.picture.setView(
			[this.zoom, 0],
			[0, this.zoom],
			[this.panX, this.panY],
			[Math.max(1, this.imageWidth), Math.max(1, this.imageHeight)],
		);
		this.onViewportChange?.(this.getViewportBounds());
	}

	/** Draw the stage at the view as it is now: one frame, the picture's pass and the labels above it. */
	private applyTransform(): void {
		this.meter?.begin();
		this.placeView();
		this.picture.draw();
	}

	/** Draw the stage again with no change to the view (its canvas resized, or the view set by hand). */
	redraw(): void {
		this.applyTransform();
	}

	private get canvas(): HTMLCanvasElement {
		return this.app.canvas as HTMLCanvasElement;
	}

	private setupEvents(): void {
		this.canvas.addEventListener('wheel', this.onWheel, { passive: false });
		this.canvas.addEventListener('pointerdown', this.onPointerDown);
		this.canvas.addEventListener('pointermove', this.onPointerMove);
		this.canvas.addEventListener('pointerup', this.onPointerUp);
		this.canvas.addEventListener('pointercancel', this.onPointerUp);
		// The pinch and the pan are the canvas's own: the browser does not scroll or zoom the page under them.
		this.canvas.style.touchAction = 'none';
		// No pointerleave→up shortcut: pointer capture keeps the pan alive
		// even when the cursor leaves the canvas mid-gesture.
		this.canvas.addEventListener('dblclick', this.onDoubleClick);
	}

	private removeEvents(): void {
		this.canvas.removeEventListener('wheel', this.onWheel);
		this.canvas.removeEventListener('pointerdown', this.onPointerDown);
		this.canvas.removeEventListener('pointermove', this.onPointerMove);
		this.canvas.removeEventListener('pointerup', this.onPointerUp);
		this.canvas.removeEventListener('pointercancel', this.onPointerUp);
		this.canvas.removeEventListener('dblclick', this.onDoubleClick);
	}

	private zoomAt(x: number, y: number, factor: number): void {
		this.viewMoved = true;
		const newZoom = Math.max(0.05, Math.min(50, this.zoom * factor));
		this.panX = x - (x - this.panX) * (newZoom / this.zoom);
		this.panY = y - (y - this.panY) * (newZoom / this.zoom);
		this.zoom = newZoom;
	}

	private onWheel = (e: WheelEvent): void => {
		e.preventDefault();
		this.meter?.request(e.timeStamp);

		const rect = this.canvas.getBoundingClientRect();
		const mx = e.clientX - rect.left;
		const my = e.clientY - rect.top;

		if (e.ctrlKey) {
			// Pinch-to-zoom (trackpad): deltaY is continuous, clamp and scale gently
			const delta = Math.max(-20, Math.min(20, e.deltaY));
			this.zoomAt(mx, my, 1 - delta * 0.003);
		} else if (Math.abs(e.deltaX) > Math.abs(e.deltaY) * 0.5) {
			// Trackpad two-finger pan (deltaX is significant)
			this.viewMoved = true;
			this.panX -= e.deltaX;
			this.panY -= e.deltaY;
		} else {
			// Mouse wheel zoom: use deltaY magnitude for proportional zoom
			// Normalize: most mice send deltaY ~100 per tick, trackpads send ~1-10
			const normalized = Math.max(-150, Math.min(150, e.deltaY));
			const factor = 1 - normalized * 0.001;
			this.zoomAt(mx, my, factor);
		}

		this.applyTransform();
	};

	private onPointerDown = (e: PointerEvent): void => {
		if (this.canPan && !this.canPan()) return;
		if (e.pointerType === 'touch') {
			this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
			if (this.touches.size === 2) {
				this.pinchDistance = this.touchSpread();
				return;
			}
		}
		this.dragging = true;
		this.lastX = e.clientX;
		this.lastY = e.clientY;
		this.canvas.style.cursor = 'grabbing';
		// Capture so the pan survives the cursor leaving the canvas mid-drag
		this.panPointerId = e.pointerId;
		this.canvas.setPointerCapture(e.pointerId);
	};

	private onPointerMove = (e: PointerEvent): void => {
		if (this.touches.has(e.pointerId)) {
			this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
			if (this.touches.size === 2) {
				const spread = this.touchSpread();
				if (this.pinchDistance > 0 && spread > 0) {
					const rect = this.canvas.getBoundingClientRect();
					const [a, b] = [...this.touches.values()];
					if (a && b) {
						this.zoomAt(
							(a.x + b.x) / 2 - rect.left,
							(a.y + b.y) / 2 - rect.top,
							spread / this.pinchDistance,
						);
						this.applyTransform();
					}
				}
				this.pinchDistance = spread;
				return;
			}
		}
		if (!this.dragging) return;

		this.meter?.request(e.timeStamp);
		this.viewMoved = true;
		this.panX += e.clientX - this.lastX;
		this.panY += e.clientY - this.lastY;
		this.lastX = e.clientX;
		this.lastY = e.clientY;

		this.applyTransform();
	};

	private onPointerUp = (e: PointerEvent): void => {
		this.touches.delete(e.pointerId);
		if (this.touches.size < 2) this.pinchDistance = 0;
		const left = [...this.touches.values()][0];
		if (left && this.touches.size === 1) {
			// The finger still down carries the pan on from where it is, not from where the pinch began.
			this.lastX = left.x;
			this.lastY = left.y;
			return;
		}
		if (this.dragging) {
			this.dragging = false;
			// The pan was the person's to make when it began, so the hand that offers it again is shown.
			this.canvas.style.cursor = 'grab';
		}
		if (this.panPointerId !== null) {
			this.canvas.releasePointerCapture(this.panPointerId);
			this.panPointerId = null;
		}
	};

	/** The distance between the two touch points. */
	private touchSpread(): number {
		const [a, b] = [...this.touches.values()];
		return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
	}

	private onDoubleClick = (): void => {
		// Double-click intentionally does nothing — use the zoom controls to reset view
	};

	/** The sliders, each 1 for the picture as it is: one uniform written and the picture's pass drawn, the labels' canvas
	 *  above it left as it is. */
	setImageAdjustments(brightness: number, contrast: number, saturation: number): void {
		this.picture.setAdjust(brightness, contrast, saturation);
		this.meter?.begin();
		this.picture.draw(false);
	}

	/** Whether the picture is larger than the view, so there is somewhere to pan to. */
	get overflows(): boolean {
		return (
			this.imageWidth * this.zoom > this.app.screen.width + 1 ||
			this.imageHeight * this.zoom > this.app.screen.height + 1
		);
	}

	/** Image pixels per CSS pixel: 1 shows the picture at its own size. */
	get scale(): number {
		return this.zoom;
	}

	/** Show the picture at its own size (one image pixel per CSS pixel), centred on the view's middle. */
	actualSize(): void {
		if (!this.shown || this.zoom <= 0) return;
		const vw = this.app.screen.width;
		const vh = this.app.screen.height;
		this.zoomAt(vw / 2, vh / 2, 1 / this.zoom);
		this.applyTransform();
	}

	/** Programmatic reset — callable from UI regardless of tool */
	resetView(): void {
		this.fitToViewport();
	}

	/** Zoom in by a fixed step, centered on canvas */
	zoomIn(): void {
		const vw = this.app.screen.width;
		const vh = this.app.screen.height;
		this.zoomAt(vw / 2, vh / 2, 1.25);
		this.applyTransform();
	}

	/** Zoom out by a fixed step, centered on canvas */
	zoomOut(): void {
		const vw = this.app.screen.width;
		const vh = this.app.screen.height;
		this.zoomAt(vw / 2, vh / 2, 0.8);
		this.applyTransform();
	}

	/** Move the view by `dx`, `dy` screen pixels: the pan tool's keyboard step. */
	panBy(dx: number, dy: number): void {
		this.viewMoved = true;
		this.panX += dx;
		this.panY += dy;
		this.applyTransform();
	}
}
