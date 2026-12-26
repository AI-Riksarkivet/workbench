import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { uiKit } from '@ui-kit/core/vite';
import { defineConfig } from 'vite';
import { APPEARANCE } from './src/appearance.ts';

// Two pages, each its own build: one that draws and changes labels, and one that only shows them, which so carries none
// of the code that draws.
export default defineConfig({
	plugins: [uiKit(APPEARANCE), tailwindcss(), svelte()],
	build: { rolldownOptions: { input: ['index.html', 'look.html'] } },
});
