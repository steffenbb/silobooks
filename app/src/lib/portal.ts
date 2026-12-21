/**
 * Render an element at the end of <body>: a sheet opened from inside a page
 * would otherwise sit in that page's stacking context, under the tab bar.
 */
export function portal(el: HTMLElement) {
  document.body.appendChild(el);
  return () => el.remove();
}
