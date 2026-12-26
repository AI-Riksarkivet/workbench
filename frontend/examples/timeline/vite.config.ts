import { svelte } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { uiKit } from '@ui-kit/core/vite';
import { defineConfig } from 'vite';
import { APPEARANCE } from './src/appearance.ts';

// Three pages, each its own build: one that draws and changes marks, one that only shows them, which so carries none of
// the code that draws, and one with a film, which alone carries its decoder.
export default defineConfig({
	plugins: [uiKit(APPEARANCE), tailwindcss(), svelte()],
	build: { rolldownOptions: { input: ['index.html', 'look.html', 'film.html'] } },
});
