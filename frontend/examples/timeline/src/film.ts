import { appearance } from '@ui-kit/core/appearance';
import { mount } from 'svelte';
import './app.css';
import { APPEARANCE } from './appearance.ts';
import Film from './Film.svelte';

appearance.start(APPEARANCE);
mount(Film, { target: document.body });
