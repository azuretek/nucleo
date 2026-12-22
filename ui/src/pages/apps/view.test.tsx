/* @vitest-environment jsdom */

import { beforeEach, expect, it, vi } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { Apps } from "./view.tsx";

// Chela for the phone and the desktop, the Chrome extension and ClawHub, then Núcleo's own support
// and docs. No store listing, download or community link goes to OpenClaw.
const EXPECTED_EXTERNAL_HREFS = [
  "https://github.com/azuretek/chela",
  "https://github.com/azuretek/chela/releases",
  "https://github.com/azuretek/chela/releases",
  "https://github.com/azuretek/chela/releases",
  "https://chromewebstore.google.com/detail/openclaw/kcdjddhmeafeomebliikmbpblkmkfoig",
  "https://github.com/azuretek/nucleo/blob/main/docs/tools/chrome-extension.md",
  "https://clawhub.ai",
  "https://github.com/azuretek/nucleo/issues/new/choose",
  "https://github.com/azuretek/nucleo/blob/main/docs/index.md",
];

beforeEach(() => i18n.setLocale("en"));

function renderIntoContainer(props: Partial<Parameters<typeof Apps>[0]> = {}) {
  const container = document.createElement("div");
  return mountSolid(() => <Apps onNavigate={vi.fn()} {...props} />, { container }).container;
}

it("renders every external link in order with safe target and rel", () => {
  const anchors = Array.from(renderIntoContainer().querySelectorAll<HTMLAnchorElement>("a[href]"));
  expect(anchors.map((anchor) => anchor.getAttribute("href"))).toEqual(EXPECTED_EXTERNAL_HREFS);
  for (const anchor of anchors) {
    expect(anchor.getAttribute("target")).toBe("_blank");
    expect(anchor.getAttribute("rel")).toContain("noopener");
    expect(anchor.getAttribute("rel")).toContain("noreferrer");
  }
});

it("offers Chela on every desktop, and no app Núcleo does not ship", () => {
  const container = renderIntoContainer();
  const titles = [...container.querySelectorAll(".apps-card__title")].map(
    (title) => title.textContent,
  );
  expect(titles).toEqual([
    "iPhone",
    "macOS",
    "Windows",
    "Linux",
    "Chrome extension",
    "Plugins and ClawHub",
  ]);
  for (const name of ["macOS", "Windows", "Linux"]) {
    const card = [...container.querySelectorAll(".apps-card")].find(
      (candidate) => candidate.querySelector("h3")?.textContent === name,
    );
    expect(card?.querySelector("a")?.textContent?.trim()).toBe("Download Chela");
  }
  expect(container.textContent).not.toMatch(/Discord|App Store|Google Play|Wear OS|Apple Watch/u);
  expect(container.querySelector("a[href^='openclaw:']")).toBeNull();
});

it("navigates to the in-app Plugins hub from the plugins card", () => {
  const onNavigate = vi.fn();
  const container = renderIntoContainer({ onNavigate });
  const buttons = [...container.querySelectorAll<HTMLButtonElement>("button.apps-card__cta")];
  expect(buttons).toMatchObject([{ textContent: expect.stringContaining("Open plugins") }]);
  buttons[0]?.click();
  expect(onNavigate).toHaveBeenCalledExactlyOnceWith("plugins");
});

it("offers device pairing from the phone section only when permitted", () => {
  expect(renderIntoContainer().querySelector(".apps-pair-hint")).toBeNull();

  const onPairDevice = vi.fn();
  const hint = renderIntoContainer({ onPairDevice }).querySelector(".apps-pair-hint");
  expect(hint?.textContent).toContain("Already have the app?");
  hint?.querySelector("button")?.click();
  expect(onPairDevice).toHaveBeenCalledOnce();
});

it("renders decorative lazy card art with a per-theme variant for every card", () => {
  const images = Array.from(renderIntoContainer().querySelectorAll(".apps-card__art img"));
  expect(images.map((image) => ["alt", "loading"].map((name) => image.getAttribute(name)))).toEqual(
    Array.from({ length: 12 }, () => ["", "lazy"]),
  );
  const sources = (theme: string) =>
    images
      .filter((image) => image.classList.contains(`apps-card__art-img--${theme}`))
      .map((image) => image.getAttribute("src"));
  const lightSrcs = sources("light");
  expect(lightSrcs).toEqual(
    Array.from({ length: 6 }, () => expect.stringMatching(/^\/app-art\/[a-z-]+\.webp$/)),
  );
  expect(sources("dark")).toEqual(lightSrcs.map((src) => src?.replace(/\.webp$/, "-dark.webp")));
});
