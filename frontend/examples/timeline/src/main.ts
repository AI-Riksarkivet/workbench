import { appearance } from '@ui-kit/core/appearance';
import { mount } from 'svelte';
import './app.css';
import { APPEARANCE } from './appearance.ts';
import App from './App.svelte';

appearance.start(APPEARANCE);
mount(App, { target: document.body });
