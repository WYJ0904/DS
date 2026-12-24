// Capture the interpolated bounds before cancelling an existing layout animation.
export function animatePanelBounds(element: HTMLElement, from: DOMRect): Animation | null {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
  const to = element.getBoundingClientRect();
  if (!to.width || !to.height) return null;
  const styles = window.getComputedStyle(element);
  const duration = styles.getPropertyValue("--ds-motion-morph").trim();
  const milliseconds = Number.parseFloat(duration) * (duration.endsWith("ms") ? 1 : 1000);
  return element.animate(
    [{ transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})` },
      { transform: "none" }],
    { duration: milliseconds || 320,
      easing: styles.getPropertyValue("--ds-motion-arrive").trim() || "cubic-bezier(.16, 1, .3, 1)" },
  );
}
