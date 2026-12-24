// Bounds notification copy by what a person sees: user-visible characters, so a cut never
// splits an emoji, a flag or a letter with its combining marks.
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** At most `max` user-visible characters, ending in an ellipsis when cut. */
export function truncateGraphemes(text: string, max: number): string {
  const parts = Array.from(graphemes.segment(text), ({ segment }) => segment);
  return parts.length > max
    ? `${parts
        .slice(0, max - 1)
        .join("")
        .trimEnd()}\u2026`
    : text;
}
