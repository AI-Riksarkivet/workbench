import type { AnnotationLayer } from '../labels/AnnotationLayer.ts';
import type { ImageView } from '../stage/ImageView.ts';
import type { InteractionManager } from './interaction/InteractionManager.ts';

/** What draws and changes the labels on one image stage: the view, the shapes, and the pointer's tools. */
export interface EngineContext {
	image: ImageView;
	shapes: AnnotationLayer;
	interaction: InteractionManager;
}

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
