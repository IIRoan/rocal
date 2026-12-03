"use client";

import { mailBodySurfaceClassName } from "./message-reader/constants";

/** The empty page a message fades into once it loads or decrypts. */
export function MessageBodyPending({
  isDark = false,
  label = "Decrypting message…",
}: {
  isDark?: boolean;
  label?: string;
}) {
  return (
    <div aria-busy className={mailBodySurfaceClassName(isDark)}>
      <output className="sr-only">{label}</output>
      <div className="h-40" />
    </div>
  );
}
