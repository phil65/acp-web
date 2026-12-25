/**
 * Text from the agent with its invisible and direction-changing characters marked, so that what
 * a person reads is what the agent sent.
 */

/** Joined emoji and emoji style: these characters hide nothing there. */
const EMOJI =
  /(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}]\uFE0F?)\u200D(?=\p{Extended_Pictographic})|(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}])\uFE0F|(?<=[0-9#*])\uFE0F(?=\u20E3)/u
    .source;
/**
 * Control characters (all but newline and tab), formatting characters (bidirectional controls,
 * zero-width ones, tags), everything Unicode displays as nothing, spaces that are not the space
 * character, and halves of surrogate pairs.
 */
const HIDDEN = new RegExp(
  `(${EMOJI})|(?![\\n\\t ])[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Z}\\p{Default_Ignorable_Code_Point}]`,
  "gu",
);

/** `text` as nodes; each hidden character is a marked element with its code point (`U+202E`). */
export function visibleText(text: string): DocumentFragment {
  const out = document.createDocumentFragment();
  let start = 0;
  for (const match of text.matchAll(HIDDEN)) {
    if (match[1] !== undefined) continue;
    if (match.index > start) out.append(text.slice(start, match.index));
    const mark = document.createElement("span");
    mark.className = "hidden-char";
    mark.title = "A character that is not visible or changes the text's direction";
    mark.textContent = `U+${match[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
    out.append(mark);
    start = match.index + match[0].length;
  }
  if (start < text.length) out.append(text.slice(start));
  return out;
}
