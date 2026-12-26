import { appearance } from '@ui-kit/core/appearance';
import { mount } from 'svelte';
import './app.css';
import { APPEARANCE } from './appearance.ts';
import App from './App.svelte';
import { opened } from './server.ts';

appearance.start(APPEARANCE);
// A build for the browser suite says what its graph drew; no other carries it.
if (import.meta.env.MODE === 'e2e')
	(await import('@workbench/graph/test-hooks')).installTestHooks();
mount(App, { target: document.body, props: { opened: await opened() } });
