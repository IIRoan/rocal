export const EMPTY_ARRAY: never[] = [];

export const PLAINTEXT_COLLAPSE_THRESHOLD = 1200;

/** The one column of an open message: title, sender, page, files and reply share its edges. */
export const READER_COLUMN_CLASS = "mx-auto w-full max-w-[808px] px-6 max-md:px-4";

/** Every box in the reader is this one surface. */
export const READER_BLOCK_CLASS = "rounded-2xl bg-foreground/[0.045]";

/** The space between a box's edge and what it holds. */
export const READER_BLOCK_PADDING_CLASS = "p-5";

/** The same space inside the mail's own document, which cannot read the classes. */
export const READER_PAGE_PADDING = "20px";

/** What the mail itself lies on: the page, or a light sheet of it for a mail kept light in the dark theme. */
export function mailBodySurfaceClassName(isDark: boolean) {
  return isDark ? "[color-scheme:dark]" : "[color-scheme:light] dark:bg-foreground";
}

export const MOVE_EXCLUDED_ROLES = new Set(["sent", "drafts"]);

export const COMMON_EMOJI = [
  "😀",
  "😂",
  "😍",
  "😭",
  "😊",
  "😅",
  "😎",
  "🤔",
  "😤",
  "🥺",
  "😏",
  "😴",
  "🤗",
  "😬",
  "🥳",
  "🤩",
  "😇",
  "😆",
  "🙄",
  "😡",
  "👍",
  "👎",
  "👏",
  "🙌",
  "🤝",
  "✌️",
  "👋",
  "🤞",
  "💪",
  "🖐️",
  "❤️",
  "💔",
  "💯",
  "🔥",
  "✨",
  "🎉",
  "🎊",
  "💡",
  "⭐",
  "🌟",
  "😻",
  "🐶",
  "🐱",
  "🌸",
  "🌈",
  "☀️",
  "🌙",
  "⚡",
  "🌊",
  "🍕",
  "🎵",
  "📷",
  "💬",
  "📩",
  "🔔",
  "📅",
  "📎",
  "🔗",
  "💻",
  "📱",
] as const;
