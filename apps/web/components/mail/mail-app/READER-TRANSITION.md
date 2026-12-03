# Mail reader sheet

How the list and the reader sheet are laid out, how a conversation slides in like a drawer once it has loaded, and how content eases in without moving anything. Read this before touching the list/reader layout or its motion. Most of the rules exist because an earlier sliding reader stuttered in Firefox on Linux.

## Files

| File | Role |
| --- | --- |
| `mail-reader-transition.ts` | The list column width, the drawer timing (`MAIL_READER_DRAWER_MS`) and the content fade (`fadeInMailReaderContent`). Change timing here only. |
| `mail-reader-layer.tsx` | `useMailReaderDrawer` and `MailReaderLayer`: one surface per conversation, hidden until ready, slid across the empty reader on open, swapped in place on a switch and slid off on close. On phones the same layer rises from the bottom, and its handle drags it closed. |
| `mail-app-main-layout.tsx` | The row on the bare canvas: the list column, then the reader sheet. |
| `mail-app-list-column.tsx` | The list on the canvas at `MAIL_LIST_WIDTH_CLASS`: `WorkspaceHeader`, the mailbox title and menu, the rows and the next event. |
| `mail-app-detail-pane.tsx` | The raised sheet taking the rest of the row (over the list on phones); shows the open conversation's layer, full compose, or the empty state. |
| `../../../hooks/use-mail-app.ts` | `isSelectedConversationReady`: the thread (a `useQuery` on `mailQueryKeys.threadMessages`), the body, its decryption and the earlier messages' previews are in. |
| `../message-reader/message-reader-body.tsx` | An empty body surface (`MessageBodyPending`) while another message in the thread loads or decrypts, then a fade in place. |
| `../message-reader/html-email-renderer.tsx` | Keeps the iframe hidden over a matching surface until its document loads, then fades it in. |

## Layout

- On desktop the list and the reader are always both on screen: the list on the bare canvas, the reader as one rounded `bg-card` sheet beside it, with space instead of a divider. The list keeps its width and the sheet fills the rest of the row, so opening, switching or closing a message never moves the list.
- With nothing open the reader shows its empty state (the Solace mark and "Select a conversation"). A closing conversation slides off over it.
- Phones show the list; an open message is a sheet over it that stops short of the top, so the edge of the list stays visible. The list is inert behind it.

## Text easing in without layout shift

- **Opening.** Each conversation (keyed by thread) gets its own `MailReaderLayer`. It renders at once but stays `invisible` and `inert` until `isSelectedConversationReady`, so the reader never shows half loaded; a small "Loading conversation" note fades in only if that takes over 350ms. From the empty state the layer then slides across the full width from the right edge (240ms); on phones it rises from the bottom at the same pace. A thread opened before comes from the query cache, so it opens without waiting while it refreshes.
- **Switching.** The conversation on screen keeps its last frame (inert) until the next one is ready, then the next simply replaces it, with no slide.
- **Closing.** The layer slides off the way it came, at the same pace and easing as the slide in; dragged down by its handle, it leaves from under the finger. It waits for the empty state's first paint, so its first frames aren't dropped. Reopening it mid-slide brings it straight back.
- **Messages inside a thread.** Picking an earlier message loads or decrypts its body in place: `MessageBodyPending` holds an empty page of 160px, and the body fades in when it arrives.
- **Iframe.** An iframe paints nothing until its document loads. The frame is transparent on the page (`mailBodySurfaceClassName` gives a mail kept light its own light surface) and stays at `opacity-0` until the first `load`, when it takes the mail's own height and fades in. `HtmlEmailRenderer` is keyed by message id, so each message fades in once. Toggling quoted text or remote images reloads the frame in place without a fade.
- All of the nested fades go through `fadeInMailReaderContent`. It holds the fade until the content has painted (`playAfterPaint`), and skips it when motion is reduced, the content sits in an `[inert]` subtree (a layer still loading or sliding out), or its layer (`[data-mail-reader-content]`) is sliding in (checked again when the fade would start, because the slide is held for its first paint too). Content that arrives during the slide just appears inside the moving block.

## Rules that keep it smooth in Firefox

1. **Only animate `translate` and `opacity`.** Firefox runs these on the compositor, so they stay smooth while React and layout keep the main thread busy. Never animate the width of the list or the reader.
2. **Fade after paint.** Heavy content (a decrypted body, an iframe) renders first and fades once painted, so its first frame is never dropped.
3. **Use WAAPI (`element.animate`), not GSAP.** GSAP writes inline styles from the main thread every frame; WAAPI opacity runs on the compositor.
4. **Anything inside the reader that needs `position: fixed` uses a portal** (Radix components already do), because the surfaces clip their overflow.

## Changing it safely

- Change the fade duration and easing only in `mail-reader-transition.ts`.
- The reader slides only with `transform` and `opacity` inside its fixed surface. Don't reintroduce a reader or list that changes width when a message opens; that layout shift is what this layout removes.
- Keep the `usePrefersReducedMotion` guards.
- Tests: `__tests__/components/mail-app.test.tsx` covers the empty state, closing a message and waiting for the thread before revealing a conversation.
