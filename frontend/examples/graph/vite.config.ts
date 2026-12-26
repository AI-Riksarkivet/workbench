import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { uiKit } from '@ui-kit/core/vite';
import { defineConfig } from 'vite';
import { APPEARANCE } from './src/appearance.ts';

/** Where `app.py` answers, for a page served by Vite: `GRAPH_APP`, else the port it listens on by default. */
const doors = { '/graph': process.env['GRAPH_APP'] ?? 'http://127.0.0.1:8091' };

// `app.py` serves what this builds, and answers the page's reads beside it. A build for the browser suite
// (`--mode e2e`) has the suite's own page too.
export default defineConfig(({ mode }) => ({
	plugins: [uiKit(APPEARANCE), tailwindcss(), svelte()],
	server: { proxy: doors },
	preview: { proxy: doors },
	build: {
		rolldownOptions: {
			input: mode === 'e2e' ? ['index.html', 'suite/index.html'] : ['index.html'],
		},
	},
}));
