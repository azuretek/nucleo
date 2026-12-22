/* @vitest-environment jsdom */
import { createRoot, createSignal } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adoptBootComposer, retireBootComposer } from "../../app/boot-composer.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import {
  BOOT_COMPOSITION_WAIT_MAX_MS,
  createComposingLatch,
  whenBootComposerSettled,
} from "./first-load-composer.ts";

function composingBootComposer(): HTMLTextAreaElement {
  document.documentElement.toggleAttribute("data-openclaw-boot-chat", true);
  const textarea = document.createElement("textarea");
  textarea.id = "openclaw-boot-composer";
  document.body.append(textarea);
  adoptBootComposer(true);
  // The boot script marks an open composition.
  textarea.setAttribute("data-composing", "");
  return textarea;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  retireBootComposer();
  document.documentElement.removeAttribute("data-openclaw-boot-chat");
  document.body.replaceChildren();
  vi.useRealTimers();
});

it("resolves the route's wait at the bound when a composition never ends", async () => {
  composingBootComposer();
  const settled = vi.fn();
  void whenBootComposerSettled(new AbortController().signal).then(settled);
  await vi.advanceTimersByTimeAsync(BOOT_COMPOSITION_WAIT_MAX_MS - 1);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toHaveBeenCalledOnce();
});

it("resolves the route's wait as soon as the composition commits", async () => {
  const textarea = composingBootComposer();
  const settled = vi.fn();
  void whenBootComposerSettled(new AbortController().signal).then(settled);
  await vi.advanceTimersByTimeAsync(10);
  textarea.removeAttribute("data-composing");
  textarea.dispatchEvent(new Event("input"));
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toHaveBeenCalledOnce();
});

it("passes a held loading stage at the bound when a composition never ends", async () => {
  composingBootComposer();
  await createRoot(async (dispose) => {
    const [stage] = createSignal(true);
    const passed = createComposingLatch(stage);
    const read = () => {
      let value = false;
      createRoot((inner) => {
        value = passed();
        inner();
      });
      return value;
    };
    flush();
    expect(read()).toBe(false);
    await vi.advanceTimersByTimeAsync(BOOT_COMPOSITION_WAIT_MAX_MS);
    flush();
    expect(read()).toBe(true);
    dispose();
  });
});
