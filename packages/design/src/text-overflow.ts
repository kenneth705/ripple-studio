/**
 * The ONE text-overflow rule, shared by the editor (hf-bridge: the "overflows" flag in the layers panel) and QA
 * (core layout-qa: `ripple_text_overflow`, a high "fit" issue once settled). In-page JS source (ES5) so both inline
 * the exact same function: the laid-out text's range rect vs its content element's box, with a 3 px tolerance
 * (flex alignment hides a top overflow from scrollHeight, so the range rect is measured, not scroll sizes).
 * Pure module: strings only.
 */
export const TEXT_OVERFLOW_TOLERANCE_PX = 3

export const TEXT_OVERFLOWS_JS = `function overflows(c) {
    try {
      var range = document.createRange();
      range.selectNodeContents(c);
      var t = range.getBoundingClientRect();
      var b = c.getBoundingClientRect();
      if (!t.width && !t.height) return false;
      var k = ${TEXT_OVERFLOW_TOLERANCE_PX};
      return t.top < b.top - k || t.bottom > b.bottom + k || t.left < b.left - k || t.right > b.right + k;
    } catch (e) { return false; }
  }`

/** Pure form of the rule (tests / server side): text rect vs box rect, same tolerance. */
export function textOverflows(
  text: { left: number; top: number; right: number; bottom: number },
  box: { left: number; top: number; right: number; bottom: number }
): boolean {
  const k = TEXT_OVERFLOW_TOLERANCE_PX
  if (text.right - text.left <= 0 && text.bottom - text.top <= 0) return false
  return text.top < box.top - k || text.bottom > box.bottom + k || text.left < box.left - k || text.right > box.right + k
}
