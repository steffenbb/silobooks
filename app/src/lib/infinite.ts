/** Attachment: call `onHit` when the element scrolls near the viewport. */
export function onVisible(onHit: () => void, margin = '600px') {
  return (el: Element) => {
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && onHit(), { rootMargin: margin });
    io.observe(el);
    return () => io.disconnect();
  };
}
