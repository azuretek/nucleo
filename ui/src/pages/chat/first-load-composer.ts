import { createSignal } from "solid-js";
import { bootComposerElement } from "../../app/boot-composer.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { projectSource } from "../../lib/reactive/projection.ts";

/** Everything that waits on an open composition gives way after this, as the chrome hold does. */
export const BOOT_COMPOSITION_WAIT_MAX_MS = 15_000;

/** True while the boot script marks an open IME composition in the boot composer. */
function bootComposerComposing(): boolean {
  return bootComposerElement()?.hasAttribute("data-composing") === true;
}
const compositionWaits = new WeakMap<HTMLTextAreaElement, number>();

function compositionWaitRemaining(): number {
  const element = bootComposerElement();
  if (!element || !bootComposerComposing()) {
    return 0;
  }
  let startedAt = compositionWaits.get(element);
  if (startedAt === undefined) {
    startedAt = Date.now();
    compositionWaits.set(element, startedAt);
  }
  return Math.max(0, startedAt + BOOT_COMPOSITION_WAIT_MAX_MS - Date.now());
}

/**
 * An open composition in the boot composer holds what would move it, for a bounded time: after
 * that a candidate left open no longer withholds the chat, and a move commits it as upstream does.
 */
export function bootComposerCompositionHolds(): boolean {
  return compositionWaitRemaining() > 0;
}

/** Whether an open composition in the boot composer holds, as a reactive read. */
export function createBootComposerComposing(): () => boolean {
  const composing = projectSource(undefined, {
    read: () => bootComposerCompositionHolds(),
    subscribe: (_source, notify) => {
      const element = bootComposerElement();
      if (!element) {
        return () => undefined;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Re-read at the bound, which no event announces.
      const check = () => {
        clearTimeout(timer);
        const remaining = compositionWaitRemaining();
        timer = remaining > 0 ? setTimeout(check, remaining) : undefined;
        notify();
      };
      const stopStart = listen(element, "compositionstart", check);
      const stopEnd = listen(element, "compositionend", check);
      // A commit can end a composition with input alone.
      const stopInput = listen(element, "input", check);
      const remaining = compositionWaitRemaining();
      timer = remaining > 0 ? setTimeout(check, remaining) : undefined;
      return () => {
        clearTimeout(timer);
        stopStart();
        stopEnd();
        stopInput();
      };
    },
    equality: (previous, next) => previous === next,
  });
  return () => composing.read();
}

/**
 * A loading stage that would move the boot composer to another frame waits while it holds an
 * open composition: a move ends the composition and leaves its text uncommitted. Once a stage
 * is passed it stays passed.
 */
export function createComposingLatch(stage: () => boolean): () => boolean {
  const composing = createBootComposerComposing();
  const [passed] = createSignal<boolean>((previous = false) => {
    const open = composing();
    return previous || (stage() && !open);
  });
  return passed;
}

/**
 * The router hands its loading frame to the route once the loader resolves, which moves the
 * boot composer. On first load the chat route resolves only once no composition is open in it.
 */
export function whenBootComposerSettled(signal: AbortSignal): Promise<void> {
  const element = bootComposerElement();
  const remaining = compositionWaitRemaining();
  if (!element || remaining === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish(), remaining);
    const stops: (() => void)[] = [() => clearTimeout(timer)];
    const finish = () => {
      for (const stop of stops) {
        stop();
      }
      resolve();
    };
    const settle = () => {
      if (!bootComposerCompositionHolds()) {
        finish();
      }
    };
    stops.push(
      listen(element, "compositionend", settle),
      // A commit can end a composition with input alone.
      listen(element, "input", settle),
      // History navigation retires the boot composer.
      listen(globalThis, "popstate", finish),
      listen(signal, "abort", finish),
    );
  });
}
