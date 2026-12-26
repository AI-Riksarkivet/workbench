import { installTestHooks } from '@workbench/atlas/test-hooks';
import { mount } from 'svelte';
import '../src/app.css';
import Suite from './Suite.svelte';

installTestHooks();
mount(Suite, { target: document.body });
