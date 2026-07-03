/** CSS selector for Cursor chat message wrappers (legacy + virtualized list). */
export const MESSAGE_WRAPPER_SELECTOR = '[data-message-index], [data-flat-index]';

/** Read sequential message index from wrapper attributes (new DOM uses data-message-index). */
export function readMessageIndexAttr(el: { getAttribute(name: string): string | null }): number {
  const raw = el.getAttribute('data-message-index') ?? el.getAttribute('data-flat-index') ?? '0';
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : 0;
}

/** Keep outermost wrappers when nested nodes both match the selector. */
export function filterOutermostMessageWrappers<T extends { contains(other: T): boolean }>(
  all: T[],
): T[] {
  return all.filter(el => !all.some(other => other !== el && other.contains(el)));
}

/** Injected into CDP evaluate() blocks — must stay in sync with helpers above. */
export const MESSAGE_WRAPPER_INPAGE_JS = `
  const MESSAGE_WRAPPER_SEL = ${JSON.stringify(MESSAGE_WRAPPER_SELECTOR)};
  function closestMessageWrapper(el) {
    if (!el) return null;
    return el.closest(MESSAGE_WRAPPER_SEL);
  }
  function queryAllMessageWrappers(root) {
    const scope = root || document;
    return scope.querySelectorAll(MESSAGE_WRAPPER_SEL);
  }
`;

/** Telegram answerCallbackQuery text limit. */
export const TELEGRAM_CALLBACK_ANSWER_MAX_LEN = 200;

export function truncateTelegramCallbackAnswer(text: string, max = TELEGRAM_CALLBACK_ANSWER_MAX_LEN): string {
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + '\u2026';
}
