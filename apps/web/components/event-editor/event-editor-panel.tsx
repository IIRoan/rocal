import { useEffect, useRef, type ReactNode } from "react";
import { slideFadeIn } from "@workspace/ui/lib/motion";

import { useEffectEvent } from "./use-effect-event";

const OPEN_LAYER_SELECTOR =
  "[data-radix-popper-content-wrapper], [data-slot='dialog-content'][data-state='open']";

/** The sheet beside the calendar; it is not modal, so the grid stays usable while an event is open. */
export function EventEditorPanel({
  ariaLabel,
  children,
  confirmsDiscard,
  contentKey,
  keyboardActive,
  onClose,
  onLeaveThen,
}: {
  ariaLabel: string;
  children: ReactNode;
  confirmsDiscard: boolean;
  /** Changes with the opened event, which moves focus into the sheet. */
  contentKey: string;
  keyboardActive: boolean;
  onClose: () => void;
  onLeaveThen: (run: () => void) => void;
}) {
  const panelRef = useRef<HTMLElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const close = useEffectEvent(onClose);
  const leaveThen = useEffectEvent(onLeaveThen);

  useEffect(() => {
    const panel = panelRef.current;
    const animation = panel
      ? slideFadeIn(panel, { x: 24 }, { duration: 240 })
      : null;
    return () => {
      animation?.cancel();
      const returnFocus = returnFocusRef.current;
      if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const panel = panelRef.current;
    const active = document.activeElement;
    if (!panel || panel.contains(active)) return;
    if (active instanceof HTMLElement) returnFocusRef.current = active;
    panel.focus({ preventScroll: true });
  }, [contentKey]);

  useEffect(() => {
    if (!keyboardActive) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Nested pickers, menus and confirm dialogs dismiss themselves first.
      if (document.querySelector(OPEN_LAYER_SELECTOR)) return;
      event.preventDefault();
      close();
    };
    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [keyboardActive]);

  // Links elsewhere on the page would drop an unsaved form without asking.
  useEffect(() => {
    if (!confirmsDiscard) return;
    let leaving = false;
    const handleClick = (event: MouseEvent) => {
      if (leaving || event.metaKey || event.ctrlKey || event.shiftKey) return;
      const target = event.target instanceof Element ? event.target : null;
      const link = target?.closest<HTMLAnchorElement>("a[href]");
      if (!link || link.target === "_blank" || panelRef.current?.contains(link)) return;
      event.preventDefault();
      event.stopPropagation();
      leaveThen(() => {
        leaving = true;
        link.click();
      });
    };
    // On window, so it runs before the route transition's own document listener.
    window.addEventListener("click", handleClick, true);
    return () => window.removeEventListener("click", handleClick, true);
  }, [confirmsDiscard]);

  return (
    <aside
      ref={panelRef}
      tabIndex={-1}
      aria-label={ariaLabel}
      data-slot="event-panel"
      // repo-rules-allow wcag-visible-focus: the panel only takes focus when it opens; its controls carry the focus style.
      className="flex w-[372px] shrink-0 flex-col overflow-hidden rounded-sheet bg-card outline-none @max-[900px]/calendar:absolute @max-[900px]/calendar:inset-y-0 @max-[900px]/calendar:right-0 @max-[900px]/calendar:z-40 @max-[900px]/calendar:ring-12 @max-[900px]/calendar:ring-background"
    >
      {children}
    </aside>
  );
}
