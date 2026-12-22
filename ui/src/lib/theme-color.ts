export type ThemeColor = {
  rgb: readonly [number, number, number];
  alpha: number;
};

export function resolveThemeColor(styles: CSSStyleDeclaration, property: string): string {
  const value = styles.getPropertyValue(property).trim();
  if (!value || /^#[\da-f]{6}$/iu.test(value)) {
    return value.toLowerCase();
  }
  const color = resolveThemeColors([value])?.[0];
  if (!color) {
    return value;
  }
  // Terminal OSC colors and Mermaid require concrete #rrggbb values.
  return `#${color.rgb
    .map((channel) =>
      Math.round(channel * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

let paletteContext: CanvasRenderingContext2D | null | undefined;
const resolvedColors = new Map<string, ThemeColor>();
// System colors, light-dark(), var() and currentcolor can change with the color scheme.
const SCHEME_DEPENDENT = /var\(|currentcolor|light-dark\(|^[a-z-]+$/iu;

/** Resolve a palette in one canvas, retaining alpha for CSS surface compositing. */
export function resolveThemeColors(values: readonly string[]): ThemeColor[] | undefined {
  if (paletteContext === undefined) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    // Every fill is read back; avoid a GPU round trip for this one-pixel surface.
    paletteContext = canvas.getContext("2d", { willReadFrequently: true });
  }
  const context = paletteContext;
  if (!context) {
    return undefined;
  }
  return values.map<ThemeColor>((value) => {
    const known = resolvedColors.get(value);
    if (known) {
      return known;
    }
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = "transparent";
    context.fillStyle = value;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b, alpha] = context.getImageData(0, 0, 1, 1).data;
    const color: ThemeColor = { rgb: [r! / 255, g! / 255, b! / 255], alpha: alpha! / 255 };
    if (!SCHEME_DEPENDENT.test(value)) {
      if (resolvedColors.size >= 256) {
        resolvedColors.clear();
      }
      resolvedColors.set(value, color);
    }
    return color;
  });
}
