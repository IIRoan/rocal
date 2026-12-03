"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { planMailThreadStack, type TimeFormat } from "@workspace/calendar-core";
import { usePrefersReducedMotion } from "@workspace/ui/hooks";
import { cn } from "@workspace/ui/lib/utils";
import { buildMailPreviewSnippet } from "@/lib/mail/mail-preview";
import type { JmapEmailMessage } from "@/lib/mail/types";
import { SenderAvatar } from "../mail-avatar";
import { fadeInMailReaderContent } from "../mail-app/mail-reader-transition";
import { formatMessageDate } from "../mail-helpers";
import { READER_BLOCK_CLASS, READER_COLUMN_CLASS } from "./constants";
import { ConversationMessageMenu } from "./conversation-message-menu";
import type {
  MessageReaderController,
  MessageReaderViewModel,
} from "../use-message-reader-controller";

const ROW_CLASS = cn(
  READER_BLOCK_CLASS,
  "flex min-h-14 shrink-0 items-center transition-colors hover:bg-foreground/[0.08] max-md:min-h-12",
);

/** The subject, then the thread as one scroll: the open message in place, the others as rows that open it. */
export function MessageReaderThreadStack({
  controller,
  view,
  title,
  children,
}: {
  controller: MessageReaderController;
  view: MessageReaderViewModel;
  title: ReactNode;
  children: ReactNode;
}) {
  const { props } = controller;
  const {
    onSelectConversationMessage,
    accountEmail,
    timeFormat,
    timezone,
    onConversationMessageDelete,
    onConversationMessageMarkUnread,
    onConversationMessageMove,
    conversationPreviews,
  } = props;
  const { orderedConversationMessages, message } = view;
  const [showAll, setShowAll] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const expandedRef = useRef<HTMLDivElement>(null);
  const shownMessageIdRef = useRef(message.id);
  const revealedIdRef = useRef<string | null>(null);
  const prefersReducedMotion = usePrefersReducedMotion();
  const entries = planMailThreadStack(
    orderedConversationMessages,
    message.id,
    showAll,
  );
  const showActions = Boolean(
    onConversationMessageDelete ||
      onConversationMessageMarkUnread ||
      onConversationMessageMove,
  );

  // Opening another message of this thread keeps the stack still: only that message fades in, scrolled into view.
  useLayoutEffect(() => {
    if (shownMessageIdRef.current === message.id) return;
    shownMessageIdRef.current = message.id;
    const scroller = scrollRef.current;
    const expanded = expandedRef.current;
    if (!scroller || !expanded) return;
    const top = expanded.offsetTop;
    if (
      top < scroller.scrollTop ||
      top > scroller.scrollTop + scroller.clientHeight / 2
    ) {
      scroller.scrollTop = top;
    }
    // The activated row unmounted with its focus; hand it to the message that replaced it.
    if (document.activeElement === document.body) expanded.focus({ preventScroll: true });
    const fade = fadeInMailReaderContent(expanded, prefersReducedMotion);
    return () => fade?.cancel();
  }, [message.id, prefersReducedMotion]);

  useLayoutEffect(() => {
    const revealedId = revealedIdRef.current;
    revealedIdRef.current = null;
    if (!revealedId) return;
    Array.from(
      scrollRef.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [],
    )
      .find((element) => element.dataset.messageId === revealedId)
      ?.focus();
  }, [showAll]);

  return (
    <div
      ref={scrollRef}
      className="relative flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
    >
      {title}
      {entries.map((entry) => {
        if (entry.kind === "folded") {
          return (
            <div key={`folded:${entry.firstHiddenId}`} className={cn(READER_COLUMN_CLASS, "shrink-0 pb-3")}>
              <button
                type="button"
                aria-expanded={false}
                onClick={() => {
                  revealedIdRef.current = entry.firstHiddenId;
                  setShowAll(true);
                }}
                className={cn(
                  ROW_CLASS,
                  "w-full cursor-pointer justify-center px-5 text-[15px] font-medium text-[var(--text-secondary)] tabular-nums hover:text-foreground",
                )}
              >
                {entry.count} more messages
              </button>
            </div>
          );
        }
        if (entry.expanded) {
          return (
            <div
              key={entry.message.id}
              ref={expandedRef}
              tabIndex={-1}
              className="flex shrink-0 flex-col not-first:pt-4 focus-visible:-outline-offset-2"
            >
              {children}
            </div>
          );
        }
        return (
          <CollapsedThreadMessage
            key={entry.message.id}
            threadMessage={entry.message}
            accountEmail={accountEmail}
            preview={
              conversationPreviews?.[entry.message.id] ??
              buildMailPreviewSnippet(entry.message)
            }
            timeFormat={timeFormat}
            timezone={timezone}
            onSelect={onSelectConversationMessage}
            onDelete={onConversationMessageDelete}
            onMarkUnread={onConversationMessageMarkUnread}
            showActions={showActions}
          />
        );
      })}
    </div>
  );
}

function CollapsedThreadMessage({
  threadMessage,
  accountEmail,
  preview,
  timeFormat,
  timezone,
  onSelect,
  onDelete,
  onMarkUnread,
  showActions,
}: {
  threadMessage: JmapEmailMessage;
  accountEmail?: string | null;
  preview: string;
  timeFormat: TimeFormat;
  timezone?: string | null;
  onSelect?: (id: string) => void;
  onDelete?: (id: string) => void;
  onMarkUnread?: (id: string) => void;
  showActions: boolean;
}) {
  const senderEmail = threadMessage.from?.[0]?.email ?? "";
  const senderName = threadMessage.from?.[0]?.name ?? undefined;
  const isOwn = Boolean(
    accountEmail && senderEmail.toLowerCase() === accountEmail.toLowerCase(),
  );
  const isRead = threadMessage.keywords?.["$seen"] === true || isOwn;
  const label = isOwn ? "You" : senderName || senderEmail || "Unknown";

  return (
    <div className={cn(READER_COLUMN_CLASS, "shrink-0 pb-3")}>
      <div className={ROW_CLASS}>
        <button
          type="button"
          data-message-id={threadMessage.id}
          aria-expanded={false}
          onClick={() => onSelect?.(threadMessage.id)}
          className={cn(
            "flex min-h-[inherit] min-w-0 flex-1 cursor-pointer items-center gap-3.5 rounded-[inherit] pl-5 text-left text-[15px] max-md:gap-3",
            showActions ? "pr-1" : "pr-5",
          )}
        >
          <SenderAvatar
            email={senderEmail}
            name={senderName}
            className="size-[30px] shrink-0 max-md:size-7"
          />
          <span
            className={cn(
              "max-w-[38%] shrink-0 truncate text-foreground",
              isRead ? "font-[550]" : "font-semibold",
            )}
          >
            {label}
          </span>
          {isRead ? null : (
            <span className="size-1.5 shrink-0 rounded-full bg-accent">
              <span className="sr-only">Unread</span>
            </span>
          )}
          <span className="min-w-0 flex-1 truncate text-[var(--text-secondary)]">
            {preview || "(No body)"}
          </span>
          <span className="shrink-0 text-sm text-muted-foreground tabular-nums">
            {formatMessageDate(threadMessage.receivedAt, timeFormat, timezone)}
          </span>
        </button>
        {showActions ? (
          <div className="flex shrink-0 items-center pr-2.5">
            <ConversationMessageMenu
              messageId={threadMessage.id}
              isRead={isRead}
              onDelete={onDelete}
              onMarkUnread={onMarkUnread}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
