/* DeepSeek Chat Demo src/components/base/Menu.module.css @ cdf9617c (MIT).
 * Native popover and roving focus retain DS support inside mobile navigation.
 */
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import styles from "./deepseek-ui/Menu.module.css";
import { clsx } from "./deepseek-ui/classes";

function position(panel: HTMLElement, trigger: HTMLElement, placement: "side" | "below") {
  const anchor = trigger.getBoundingClientRect();
  const viewport = window.visualViewport;
  const x = (viewport?.offsetLeft ?? 0) + 8;
  const y = (viewport?.offsetTop ?? 0) + 8;
  const right = x + (viewport?.width ?? document.documentElement.clientWidth) - 16;
  const bottom = y + (viewport?.height ?? document.documentElement.clientHeight) - 16;
  panel.style.maxWidth = Math.max(0, right - x) + "px";
  panel.style.maxHeight = Math.max(0, bottom - y) + "px";
  const width = panel.offsetWidth;
  const height = panel.offsetHeight;
  let left = anchor.right - width;
  let top = anchor.bottom + 4;
  if (placement === "side" && anchor.right + 4 + width <= right) {
    left = anchor.right + 4;
    top = anchor.top;
  } else if (top + height > bottom && anchor.top - 4 - height >= y) {
    top = anchor.top - 4 - height;
  }
  panel.style.left = Math.max(x, Math.min(left, right - width)) + "px";
  panel.style.top = Math.max(y, Math.min(top, bottom - height)) + "px";
}

export function CompactMenu({ label, title, parentClass, triggerClass, menuClass = "", triggerContent, placement, disabled, children }: {
  label: string;
  title?: string;
  parentClass?: string;
  triggerClass: string;
  menuClass?: string;
  triggerContent: ReactNode;
  placement: "side" | "below";
  disabled?: boolean;
  children: (close: () => void) => ReactNode;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const preferredFocus = useRef<"first" | "last">("first");
  const [open, setOpen] = useState(false);

  useLayoutEffect(() => {
    const panel = menu.current;
    if (!panel?.showPopover) return;
    panel.setAttribute("popover", "auto");
    const update = () => { setOpen(panel.matches(":popover-open")); };
    panel.addEventListener("toggle", update);
    return () => panel.removeEventListener("toggle", update);
  }, []);

  function setVisible(visible: boolean) {
    const panel = menu.current;
    if (panel?.showPopover && panel.matches(":popover-open") !== visible) {
      if (visible) panel.showPopover();
      else panel.hidePopover();
    }
    setOpen(visible);
  }

  function close() {
    setVisible(false);
    trigger.current?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    const panel = menu.current;
    const control = trigger.current;
    if (!open || !panel || !control) return;
    const viewport = window.visualViewport;
    const reposition = () => position(panel, control, placement);
    reposition();
    const buttons = panel.querySelectorAll<HTMLButtonElement>("button:enabled");
    (buttons[preferredFocus.current === "last" ? buttons.length - 1 : 0] ?? panel).focus({ preventScroll: true });
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !panel.contains(event.target) && !control.contains(event.target)) setVisible(false);
    };
    if (!panel.showPopover) document.addEventListener("pointerdown", dismissOutside, true);
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    viewport?.addEventListener("resize", reposition);
    viewport?.addEventListener("scroll", reposition);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
      viewport?.removeEventListener("resize", reposition);
      viewport?.removeEventListener("scroll", reposition);
    };
  }, [open, placement]);

  function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled")];
    if (!buttons.length) return;
    event.preventDefault();
    const current = buttons.findIndex((item) => item === event.target);
    const index = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 :
      (current + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[index]?.focus();
  }

  return <div className={parentClass}>
    <button ref={trigger} type="button" className={triggerClass} aria-label={label} title={title} disabled={disabled}
      aria-expanded={open} aria-controls={id} onClick={() => {
        preferredFocus.current = "first";
        setVisible(!open);
      }} onKeyDown={(event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        preferredFocus.current = event.key === "ArrowDown" ? "first" : "last";
        setVisible(true);
      }}>{triggerContent}</button>
    <div ref={menu} id={id} className={clsx(styles.menu, "compact-menu", menuClass)}
      data-open={open || undefined} tabIndex={-1} onKeyDown={moveFocus}>
      {children(close)}
    </div>
  </div>;
}
