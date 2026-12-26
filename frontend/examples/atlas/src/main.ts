import { appearance } from '@ui-kit/core/appearance';
import { mount } from 'svelte';
import './app.css';
import { APPEARANCE } from './appearance.ts';
import App from './App.svelte';
import type { Described } from './described.ts';

appearance.start(APPEARANCE);
// A build for the browser suite says what its map drew; no other carries it.
if (import.meta.env.MODE === 'e2e')
	(await import('@workbench/atlas/test-hooks')).installTestHooks();
const answer = await fetch('/atlas/space');
mount(App, { target: document.body, props: { space: (await answer.json()) as Described } });
