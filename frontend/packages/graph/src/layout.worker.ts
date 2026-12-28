/// <reference lib="webworker" />
import { layoutGraph, type EdgeColumns, type NodeColumns } from './force-layout.ts';

/** One graph laid out off the thread that draws (`./layout-apart.ts`): its columns in, where it stands out. */
self.onmessage = ({ data }: MessageEvent<[NodeColumns, EdgeColumns, number | undefined]>) =>
	(self as unknown as DedicatedWorkerGlobalScope).postMessage(layoutGraph(...data));
