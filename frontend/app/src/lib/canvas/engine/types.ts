import type { AnnotationLayer } from './layer/AnnotationLayer.js';
import type { ImageView } from '#lib/media/image/ImageView.ts';
import type { InteractionManager } from './interaction/InteractionManager.js';

/** One labeling canvas's engine on its image stage: the view, the shapes, and the pointer's tools. */
export interface EngineContext {
	image: ImageView;
	shapes: AnnotationLayer;
	interaction: InteractionManager;
}

export type { ViewportBounds } from '#lib/media/image/ImageView.ts';

export type Tool =
	| 'select'
	| 'pan'
	| 'rect'
	| 'polygon'
	| 'magnetic'
	| 'lasso'
	| 'pencil'
	| 'point'
	| 'line'
	| 'brush';
