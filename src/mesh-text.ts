/**
 * Cleaning of untrusted mesh text before it is written to the group log or the
 * alert feed, which an agent or a chat reads later.
 *
 * Characters that show nothing can hide instructions from the owner while a
 * model still reads them (Unicode tag characters, variation selectors used as
 * a byte channel), reverse the visible order (bidi controls) or split a word
 * so that a keyword no longer matches (zero-width characters). They are
 * removed. Visible text in every script is kept as it is. The joiners that
 * emoji, Persian and Indic scripts need (ZWJ, ZWNJ) and the emoji/text
 * variation selectors are kept, but never more than one in a row.
 *
 * This is not a filter for hostile wording: visible text can still contain
 * instructions, so every reader must treat it as untrusted.
 */
const HIDDEN = new RegExp(
  "[" +
    // C0 and C1 controls except tab and line feed
    "\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f" +
    // soft hyphen, grapheme joiner, Arabic letter mark, Hangul and Khmer fillers, Mongolian selectors
    "\\u00ad\\u034f\\u061c\\u115f\\u1160\\u17b4\\u17b5\\u180b-\\u180f\\u3164\\uffa0" +
    // zero-width space, direction marks, bidi controls, invisible operators
    "\\u200b\\u200e\\u200f\\u202a-\\u202e\\u2060-\\u206f" +
    // variation selectors 1-14 (15 and 16 stay for emoji), BOM, interlinear annotation
    "\\ufe00-\\ufe0d\\ufeff\\ufff9-\\ufffb" +
    // shorthand and musical format controls, tag characters, variation selectors 17-256
    "\\u{1bca0}-\\u{1bca3}\\u{1d173}-\\u{1d17a}\\u{e0000}-\\u{e0fff}" +
    "]",
  "gu",
);

export function cleanMeshText(value: string): string {
  return value
    .replace(/[\u2028\u2029]/g, "\n")
    .replace(HIDDEN, "")
    .replace(/([\u200c\u200d\ufe0e\ufe0f])[\u200c\u200d\ufe0e\ufe0f]+/g, (run) =>
      // VS16 followed by one ZWJ is a normal emoji sequence (for example a rainbow flag).
      run.startsWith("\ufe0f\u200d") ? "\ufe0f\u200d" : run[0]!,
    )
    .trim();
}

/**
 * A station name is chosen by the station itself, so it is as untrusted as a
 * message. Cleaned like one, and always a single line, so a name cannot look
 * like a separate paragraph in a list or an agent prompt.
 */
export function cleanMeshName(value: string): string {
  return cleanMeshText(value).replace(/[\t\n]+/g, " ");
}
