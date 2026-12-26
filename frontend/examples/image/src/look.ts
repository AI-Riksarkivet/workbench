import { appearance } from '@ui-kit/core/appearance';
import { mount } from 'svelte';
import './app.css';
import { APPEARANCE } from './appearance.ts';
import Look from './Look.svelte';

appearance.start(APPEARANCE);
mount(Look, { target: document.body });
