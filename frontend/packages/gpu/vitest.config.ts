import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vitest/config';

/** The unit tests' own: a component or a `.svelte.ts` module is compiled as the app that uses this package compiles it. */
export default defineConfig({ plugins: [svelte()], resolve: { conditions: ['browser'] } });
