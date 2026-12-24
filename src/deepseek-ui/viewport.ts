/* DeepSeek Chat Demo src/app/viewport.ts @ cdf9617c (MIT).
 * Copyright (c) 2026 DeepSeek. See /licenses/deepseek-chat-demo.txt.
 */
import { useSyncExternalStore } from "react";

const query = typeof window === "undefined" ? null : window.matchMedia("not all and (min-width: 768px)");
const subscribe = (onChange: () => void) => {
  query?.addEventListener("change", onChange);
  return () => query?.removeEventListener("change", onChange);
};

export const useIsMobile = () => useSyncExternalStore(subscribe, () => query?.matches ?? false);
export const floatingRoot = (anchor: HTMLElement | null) =>
  anchor?.closest<HTMLElement>("dialog[open], .workspace") ?? document.body;
