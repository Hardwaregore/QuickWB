/**
 * How the tools ask for a graph's interact mode without knowing about its DOM
 * (src/graph/editor.ts listens; nothing happens when nobody does).
 */
type Listener = (id: string) => void;

let listener: Listener | null = null;

export function onGraphInteractRequest(fn: Listener | null): void {
  listener = fn;
}

/** Let the pointer and keyboard pan, zoom or rotate inside this graph element. */
export function requestGraphInteract(id: string): void {
  listener?.(id);
}
