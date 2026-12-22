/**
 * Telling when an element nears the window, once: what a list of pictures asks before it has one signed, so a page of
 * two hundred asks for what is looked at. One observer serves every element of the page.
 */
import type { Attachment } from 'svelte/attachments';

/** How far out of sight an element already counts, so its picture is there when it is scrolled to: past the window's
 *  edge, and past the edge of the box of the page it scrolls in, which the window's margin does not widen. */
const NEAR = '300px 0px';

const seen = new WeakMap<Element, () => void>();
let observer: IntersectionObserver | null = null;

/** An attachment that calls `near` once, when the element first comes near to being seen. */
export function onceNear(near: () => void): Attachment<Element> {
	return (node) => {
		observer ??= new IntersectionObserver(
			(entries) => {
				for (const { isIntersecting, target } of entries) {
					if (!isIntersecting) continue;
					observer?.unobserve(target);
					seen.get(target)?.();
				}
			},
			{ rootMargin: NEAR, scrollMargin: NEAR },
		);
		seen.set(node, near);
		observer.observe(node);
		return () => observer?.unobserve(node);
	};
}
