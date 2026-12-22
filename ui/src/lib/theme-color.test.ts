/** @vitest-environment node */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// A canvas that reports the channels of the last fill, like a browser does.
function stubCanvasDocument() {
  const contexts: { fillStyle: string; reads: number }[] = [];
  const createElement = vi.fn(() => {
    const context = {
      fillStyle: "",
      reads: 0,
      clearRect: () => undefined,
      fillRect: () => undefined,
      getImageData() {
        context.reads += 1;
        const match = /^rgb\((\d+) (\d+) (\d+)\)$/u.exec(context.fillStyle);
        return {
          data: match ? [Number(match[1]), Number(match[2]), Number(match[3]), 255] : [0, 0, 0, 0],
        };
      },
    };
    contexts.push(context);
    return { width: 0, height: 0, getContext: () => context };
  });
  vi.stubGlobal("document", { createElement });
  return { createElement, contexts };
}
const styles = (values: Record<string, string>) =>
  ({ getPropertyValue: (property: string) => values[property] ?? "" }) as CSSStyleDeclaration;

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

it("resolves each concrete palette color once on one canvas", async () => {
  const { createElement, contexts } = stubCanvasDocument();
  const { resolveThemeColor } = await import("./theme-color.ts");
  const palette = styles({ "--accent": "rgb(1 2 3)", "--primary": "rgb(4 5 6)" });
  expect(resolveThemeColor(palette, "--accent")).toBe("#010203");
  expect(resolveThemeColor(palette, "--accent")).toBe("#010203");
  expect(resolveThemeColor(palette, "--primary")).toBe("#040506");
  expect(createElement).toHaveBeenCalledTimes(1);
  expect(contexts.reduce((sum, context) => sum + context.reads, 0)).toBe(2);
});

it("reads scheme-dependent colors on every call", async () => {
  const { contexts } = stubCanvasDocument();
  const { resolveThemeColor } = await import("./theme-color.ts");
  const palette = styles({ "--bg": "light-dark(rgb(1 2 3), rgb(4 5 6))" });
  resolveThemeColor(palette, "--bg");
  resolveThemeColor(palette, "--bg");
  expect(contexts.reduce((sum, context) => sum + context.reads, 0)).toBe(2);
});
