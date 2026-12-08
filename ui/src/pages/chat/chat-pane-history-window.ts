import { formatUiError } from "../../lib/format-error.ts";
import { parseCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import {
  loadNewerChatHistoryPage,
  trimChatHistoryWindow,
  visibleTranscriptSeqRange,
} from "./chat-history-newer-page.ts";
import {
  fetchStagedOlderHistoryPage,
  isStagedOlderHistoryPageCurrent,
  type StagedOlderHistoryPage,
} from "./chat-history-request.ts";
import {
  commitCurrentChatHistorySnapshot,
  type ChatHistoryResult,
} from "./chat-history-snapshot.ts";
import {
  CHAT_HISTORY_LOOKAHEAD_MESSAGES,
  countMessagesAfter,
  countMessagesBefore,
  olderPaginationForWindow,
  renderedChatHistoryMessages,
  resolveChatHistoryGap,
} from "./chat-history-window.ts";
import type { ChatHistoryHost } from "./chat-state-contract.ts";
import { publishChatSessionProjectionMessages } from "./history-merge.ts";
import type { ChatScrollHost } from "./scroll.ts";

type HistoryDirection = "older" | "newer";

type ChatHistoryWindowPane = {
  state(): (ChatHistoryHost & ChatScrollHost) | undefined;
  whenUpdated(): Promise<unknown>;
  scrollElement(): HTMLElement | null;
  /** An older read is loading or queued. */
  olderBusy(): boolean;
  /** Older history exists and automatic reads are not blocked by a failure. */
  canAutoLoadOlder(): boolean;
  loadOlder(): Promise<boolean>;
  /** Void every older read in flight. */
  retireOlderReads(): void;
};

/**
 * The pane's side of the history window (chat-history-window.ts): read ahead by
 * message count in the direction the reader moves, refill the dropped range on
 * the way back down, and return to the live end on request.
 */
export class ChatHistoryWindowController {
  private activeNewerLoad: Promise<boolean> | null = null;
  private generation = 0;
  private frame: number | null = null;
  private direction: HistoryDirection | null = null;
  // Only reads the lookahead started continue it; bootstrap and manual reads keep their own policy.
  private olderLookaheadPending = false;
  private trimDeferred = false;
  // Staged prefetch: after a consumed older page, the next page is fetched in
  // the background and parked here, so the following boundary crossing
  // prepends without a visible round trip. One slot per pane; the claim is
  // validated at consume time. Catalog sessions stay reactive: their opaque
  // cursor loads apply directly to pane state and cannot be parked.
  stagedOlderPage: StagedOlderHistoryPage | null = null;
  stagedOlderLoad: Promise<void> | null = null;
  // Bumped only by viewport resets: ordinary loads must not invalidate an
  // in-flight prefetch or the join path could never consume it.
  private stagedOlderGeneration = 0;

  constructor(private readonly pane: ChatHistoryWindowPane) {}

  retireStaged(): void {
    this.stagedOlderGeneration += 1;
    this.stagedOlderPage = null;
    this.stagedOlderLoad = null;
  }

  stageNextOlderPage(state: ChatHistoryHost): void {
    if (this.stagedOlderPage || this.stagedOlderLoad) {
      return;
    }
    const pagination = state.chatHistoryPagination;
    if (!pagination.hasMore || parseCatalogSessionKey(state.sessionKey)) {
      return;
    }
    const generation = this.stagedOlderGeneration;
    // One async closure keeps the bookkeeping inside the awaited promise, so a
    // joiner resuming from this load always observes the staged page and the
    // cleared in-flight slot together. The generation guard keeps a stale
    // finally (fetch outliving a viewport reset) off a successor's slot.
    this.stagedOlderLoad = (async () => {
      try {
        const staged = await fetchStagedOlderHistoryPage(state, pagination.nextOffset);
        if (staged && generation === this.stagedOlderGeneration && this.pane.state() === state) {
          this.stagedOlderPage = staged;
        }
      } catch {
        // Prefetch is best-effort: the reactive path owns retries, error
        // surfacing, and the blocked-until-intent machinery.
      } finally {
        if (generation === this.stagedOlderGeneration) {
          this.stagedOlderLoad = null;
        }
      }
    })();
  }

  // Single-consume: an invalid staged page is discarded rather than retried so
  // stale prefetches can never shadow the reactive path's fresh cursor.
  takeStagedOlderPage(state: ChatHistoryHost): ChatHistoryResult | null {
    const staged = this.stagedOlderPage;
    if (!staged) {
      return null;
    }
    this.stagedOlderPage = null;
    return isStagedOlderHistoryPageCurrent(state, staged) ? staged.result : null;
  }

  get newerBusy(): boolean {
    return this.activeNewerLoad !== null;
  }

  reset(): void {
    this.olderLookaheadPending = false;
    this.trimDeferred = false;
    this.generation += 1;
    this.activeNewerLoad = null;
    if (this.frame !== null) {
      cancelAnimationFrame(this.frame);
      this.frame = null;
    }
    this.direction = null;
  }

  /** Read ahead once per frame, in the direction of the latest movement. */
  schedule(direction: HistoryDirection): void {
    this.direction = direction;
    if (this.frame !== null) {
      return;
    }
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      const pending = this.direction;
      this.direction = null;
      if (pending) {
        this.evaluate(pending);
      }
    });
  }

  /** An older page landed under a touch; bound the window once the touch lifts. */
  deferTrim(): void {
    this.trimDeferred = true;
  }

  flushTrim(): void {
    if (!this.trimDeferred) {
      return;
    }
    this.trimDeferred = false;
    void this.pane.whenUpdated().then(() =>
      requestAnimationFrame(() => {
        const state = this.pane.state();
        if (!state || this.pane.olderBusy() || this.activeNewerLoad) {
          return;
        }
        const range = visibleTranscriptSeqRange(this.pane.scrollElement());
        const rowsAbove = range ? countMessagesBefore(state.chatMessages, range.first) : 0;
        trimChatHistoryWindow(state, state.chatMessages, rowsAbove);
        commitCurrentChatHistorySnapshot(state);
        state.requestUpdate?.();
      }),
    );
  }

  /** A reader still within the lookahead after a page landed gets the next page too. */
  afterLoad(direction: HistoryDirection, loaded: boolean): boolean {
    const continues = direction === "newer" || this.olderLookaheadPending;
    if (direction === "older") {
      this.olderLookaheadPending = false;
    }
    if (loaded && continues) {
      void this.pane.whenUpdated().then(() => this.schedule(direction));
    }
    return loaded;
  }

  /** Reader scrolling, never layout or programmatic correction, drives read-ahead. */
  observeScroll(
    root: HTMLElement | null,
    previousScrollTop: number | null,
    transcript: { isMaintenanceScroll: boolean; isProgrammaticScroll: boolean },
  ): void {
    if (
      root !== null &&
      previousScrollTop !== null &&
      root.scrollTop !== previousScrollTop &&
      !transcript.isMaintenanceScroll &&
      !transcript.isProgrammaticScroll
    ) {
      this.schedule(root.scrollTop < previousScrollTop ? "older" : "newer");
    }
  }

  /** A wheel held against a loaded edge emits no scroll; read ahead from it too. */
  observeWheel(event: Event): void {
    if (event instanceof WheelEvent && event.deltaY !== 0) {
      this.schedule(event.deltaY < 0 ? "older" : "newer");
    }
  }

  private evaluate(direction: HistoryDirection): void {
    const state = this.pane.state();
    if (
      !state?.connected ||
      parseCatalogSessionKey(state.sessionKey) ||
      this.pane.olderBusy() ||
      this.activeNewerLoad
    ) {
      return;
    }
    const range = visibleTranscriptSeqRange(this.pane.scrollElement());
    if (!range) {
      return;
    }
    const rendered = renderedChatHistoryMessages(state);
    if (direction === "older") {
      if (
        this.pane.canAutoLoadOlder() &&
        countMessagesBefore(rendered, range.first) < CHAT_HISTORY_LOOKAHEAD_MESSAGES
      ) {
        this.olderLookaheadPending = true;
        void this.pane.loadOlder();
      }
      return;
    }
    if (
      resolveChatHistoryGap(state) &&
      countMessagesAfter(rendered, range.last) < CHAT_HISTORY_LOOKAHEAD_MESSAGES
    ) {
      void this.loadNewer();
    }
  }

  /** Return to the live end: drop the history above the gap, as a jump to latest does. */
  release(): void {
    const state = this.pane.state();
    const resolved = state ? resolveChatHistoryGap(state) : null;
    if (!state || !resolved) {
      return;
    }
    // Reads issued against the dropped history must not land on the live end.
    this.pane.retireOlderReads();
    this.retireStaged();
    this.reset();
    const live = state.chatMessages.slice(resolved.liveStart);
    publishChatSessionProjectionMessages(state, live);
    state.chatHistoryGap = null;
    state.chatHistoryPagination = olderPaginationForWindow(live, state.chatHistoryPagination);
    commitCurrentChatHistorySnapshot(state);
    state.requestUpdate?.();
  }

  async loadNewer(): Promise<boolean> {
    if (this.activeNewerLoad) {
      return this.activeNewerLoad;
    }
    const load = this.performNewerLoad();
    this.activeNewerLoad = load;
    try {
      return this.afterLoad("newer", await load);
    } finally {
      if (this.activeNewerLoad === load) {
        this.activeNewerLoad = null;
      }
    }
  }

  private async performNewerLoad(): Promise<boolean> {
    const state = this.pane.state();
    if (!state || this.pane.olderBusy() || !resolveChatHistoryGap(state)) {
      return false;
    }
    const generation = ++this.generation;
    const isCurrent = () => generation === this.generation && this.pane.state() === state;
    let outcome: Awaited<ReturnType<typeof loadNewerChatHistoryPage>>;
    try {
      outcome = await loadNewerChatHistoryPage(state, isCurrent);
    } catch (error) {
      if (isCurrent()) {
        state.lastError = formatUiError(error);
        state.requestUpdate?.();
      }
      return false;
    }
    if (outcome.kind === "applied" && outcome.droppedOlder > 0) {
      // A staged older page was read against the dropped history.
      this.retireStaged();
    }
    if (outcome.kind !== "none") {
      state.requestUpdate?.();
    }
    return outcome.kind !== "none";
  }
}
