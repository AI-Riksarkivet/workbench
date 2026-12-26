// The e2e suite's ports, one place, every one inside a window of 16 from one base: `E2E_PORT_BASE` (4310 when
// unset). The edge, the origin the browser uses, is at the base; serve.ts behind it at the base + 1 (`../edge.ts`'s
// INNER_PORT); the atlas's example app and the server of its table at the
// base + 2 and + 3, the graph's and the server of its tables at the base + 4 and + 5, the picture's, which has no server,
// at the base + 6, and the time line's, which has none either, at the base + 7; the mocks at the base + 11 to + 14. So two bases 16 or more apart never share a port.
//
// The host runs one Playwright run at a time, under one host-wide lock (`make app-e2e`, `make dagger-e2e`), so the
// base is not there for two runs at once: it is there so a run never meets a foreign server on its ports, such as
// another session's stack, which off CI `reuseExistingServer` would take for the suite's own.
const DEFAULT_PORT_BASE = 4310;
/** The ports derived lie in base .. base + WINDOW - 1. */
const WINDOW = 16;

function portBase(): number {
	const given = process.env.E2E_PORT_BASE;
	if (given === undefined || given === '') return DEFAULT_PORT_BASE;
	const base = Number(given);
	if (!Number.isInteger(base) || base < 1024 || base + WINDOW - 1 > 65_535) {
		throw new RangeError(
			`E2E_PORT_BASE must be an integer from 1024 to ${65_536 - WINDOW}, not ${JSON.stringify(given)}`,
		);
	}
	return base;
}

const BASE = portBase();
export const EDGE_PORT = BASE;
export const EDGE = `http://localhost:${EDGE_PORT}`;
export const SERVE_PORT = BASE + 1;
export const ATLAS_EXAMPLE_PORT = BASE + 2;
export const ATLAS_TABLE_PORT = BASE + 3;
export const GRAPH_EXAMPLE_PORT = BASE + 4;
export const GRAPH_TABLES_PORT = BASE + 5;
export const IMAGE_EXAMPLE_PORT = BASE + 6;
export const TIMELINE_EXAMPLE_PORT = BASE + 7;
export const MOCK_OIDC_PORT = BASE + 11;
export const MOCK_VIEWER_PORT = BASE + 12;
export const MOCK_SEARCH_PORT = BASE + 13;
export const MOCK_ANNOTATOR_PORT = BASE + 14;
