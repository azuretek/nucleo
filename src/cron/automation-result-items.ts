import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sanitizeChatDisplayText } from "../shared/text/chat-display.js";

export const AUTOMATION_RESULT_ITEMS_FENCE = "openclaw-items";

export const AUTOMATION_RESULT_ITEM_LIMITS = {
  blockBytes: 65_536,
  items: 50,
  key: 64,
  line: 500,
  title: 120,
  cardText: 4_000,
  links: 10,
  linkLabel: 120,
  linkUrl: 2_048,
  facts: 20,
  factLabel: 60,
  factValue: 300,
} as const;

export type AutomationResultItemCard = {
  text?: string;
  links?: { label: string; url: string }[];
  facts?: { label: string; value: string }[];
};

export type AutomationResultItem = {
  key: string;
  line: string;
  title: string;
  card: AutomationResultItemCard;
};

export type StoredAutomationResultItem = AutomationResultItem & { ref: string };

export type AutomationResultItemOrigin = {
  key: string;
  title: string;
  automationTitle: string;
  sourceSessionKey: string;
};

export type AutomationResultItemsParse = {
  text: string;
  items: AutomationResultItem[];
  dropped: number;
  blockError?: "too-large" | "invalid-json" | "not-an-items-object" | "unclosed";
};

const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u;
const OPEN_FENCE = /^ {0,3}(\x60{3,}|~{3,})[ \t]*openclaw-items[ \t]*$/u;

function singleLine(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  // A title or label is shown as a conversation name and a card line. A bidi override, isolate or
  // zero-width character there can make it read as other text, so the shared display sanitizer
  // turns each one into a visible "?" instead of letting it act.
  const text = sanitizeChatDisplayText(value.replace(/\p{Cc}+/gu, " "))
    .replace(/\s+/gu, " ")
    .trim();
  return text && text.length <= max ? text : undefined;
}

function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > AUTOMATION_RESULT_ITEM_LIMITS.linkUrl) {
    return undefined;
  }
  const url = URL.parse(value.trim());
  return url?.protocol === "https:" && url.hostname ? url.href : undefined;
}

function readEntries<T>(
  value: unknown,
  max: number,
  read: (entry: Record<string, unknown>) => T | undefined,
): T[] | undefined | false {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length > max) {
    return false;
  }
  const entries: T[] = [];
  for (const entry of value) {
    const parsed = isRecord(entry) ? read(entry) : undefined;
    if (!parsed) {
      return false;
    }
    entries.push(parsed);
  }
  return entries;
}

function readCard(value: unknown): AutomationResultItemCard | undefined {
  if (value === undefined) {
    return {};
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const limits = AUTOMATION_RESULT_ITEM_LIMITS;
  if (
    value.text !== undefined &&
    (typeof value.text !== "string" || value.text.length > limits.cardText)
  ) {
    return undefined;
  }
  const links = readEntries(value.links, limits.links, (link) => {
    const label = singleLine(link.label, limits.linkLabel);
    const url = httpsUrl(link.url);
    return label && url ? { label, url } : undefined;
  });
  const facts = readEntries(value.facts, limits.facts, (fact) => {
    const label = singleLine(fact.label, limits.factLabel);
    const factValue = singleLine(fact.value, limits.factValue);
    return label && factValue ? { label, value: factValue } : undefined;
  });
  if (links === false || facts === false) {
    return undefined;
  }
  const text = typeof value.text === "string" ? value.text.replace(/\r\n?/gu, "\n").trim() : "";
  return {
    ...(text ? { text } : {}),
    ...(links?.length ? { links } : {}),
    ...(facts?.length ? { facts } : {}),
  };
}

function readItem(
  value: unknown,
  visibleLines: ReadonlySet<string>,
): AutomationResultItem | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const limits = AUTOMATION_RESULT_ITEM_LIMITS;
  const key =
    typeof value.key === "string" && value.key.length <= limits.key && KEY_PATTERN.test(value.key)
      ? value.key
      : undefined;
  const line =
    typeof value.line === "string" && value.line.length <= limits.line
      ? value.line.trim()
      : undefined;
  const title = singleLine(value.title, limits.title);
  const card = readCard(value.card);
  return key && line && visibleLines.has(line) && title && card
    ? { key, line, title, card }
    : undefined;
}

function closingFence(fence: string): RegExp {
  const mark = fence.startsWith("~") ? "~" : "\\x60";
  return new RegExp("^ {0,3}" + mark + "{" + fence.length + ",}[ \\t]*$", "u");
}

function stripBlocks(text: string): { visible: string; bodies: string[]; unclosed: boolean } {
  const lines = text.split(/\r?\n/u);
  const kept: string[] = [];
  const bodies: string[] = [];
  let unclosed = false;
  for (let index = 0; index < lines.length; index++) {
    const open = OPEN_FENCE.exec(lines[index]!);
    if (!open) {
      kept.push(lines[index]!);
      continue;
    }
    const close = closingFence(open[1]!);
    const body: string[] = [];
    for (index++; index < lines.length && !close.test(lines[index]!); index++) {
      body.push(lines[index]!);
    }
    unclosed ||= index >= lines.length;
    bodies.push(body.join("\n"));
  }
  return {
    visible: kept
      .join("\n")
      .replace(/\n{3,}/gu, "\n\n")
      .trim(),
    bodies,
    unclosed,
  };
}

/** The result text a person reads: every items block removed. Stored run text keeps the block. */
export function stripAutomationResultItems(text: string): string {
  return parseAutomationResultItems(text).text;
}

function visibleText(text: string | undefined): string | undefined {
  const visible = text === undefined ? undefined : stripAutomationResultItems(text);
  return visible === text ? text : visible || undefined;
}

function withSummary<T extends { summary?: string }>(value: T, summary: string | undefined): T {
  const { summary: _raw, ...rest } = value;
  return (summary === undefined ? rest : { ...rest, summary }) as T;
}

/** A run's record as it is shown or delivered: its result text, and the diagnostics' copy of
    it, without items blocks. */
export function withoutAutomationResultItems<
  T extends { summary?: string; diagnostics?: { summary?: string } },
>(entry: T): T {
  const summary = visibleText(entry.summary);
  const diagnostics = entry.diagnostics;
  const diagnosticsSummary = visibleText(diagnostics?.summary);
  if (summary === entry.summary && diagnosticsSummary === diagnostics?.summary) {
    return entry;
  }
  const visible = withSummary(entry, summary);
  return diagnostics
    ? { ...visible, diagnostics: withSummary(diagnostics, diagnosticsSummary) }
    : visible;
}

export function parseAutomationResultItems(text: string): AutomationResultItemsParse {
  if (!text.includes(AUTOMATION_RESULT_ITEMS_FENCE)) {
    return { text, items: [], dropped: 0 };
  }
  const { visible, bodies, unclosed } = stripBlocks(text);
  if (bodies.length === 0) {
    return { text, items: [], dropped: 0 };
  }
  const result: AutomationResultItemsParse = { text: visible, items: [], dropped: 0 };
  if (unclosed) {
    return { ...result, blockError: "unclosed" };
  }
  const bytes = bodies.reduce((sum, body) => sum + new TextEncoder().encode(body).byteLength, 0);
  if (bytes > AUTOMATION_RESULT_ITEM_LIMITS.blockBytes) {
    return { ...result, blockError: "too-large" };
  }
  const entries: unknown[] = [];
  for (const body of bodies) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return { ...result, blockError: "invalid-json" };
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.items)) {
      return { ...result, blockError: "not-an-items-object" };
    }
    entries.push(...parsed.items);
  }
  const visibleLines = new Set(visible.split("\n").map((line) => line.trim()));
  const keys = new Set<string>();
  const usedLines = new Set<string>();
  for (const entry of entries) {
    const item =
      result.items.length < AUTOMATION_RESULT_ITEM_LIMITS.items
        ? readItem(entry, visibleLines)
        : undefined;
    if (!item || keys.has(item.key) || usedLines.has(item.line)) {
      result.dropped++;
      continue;
    }
    keys.add(item.key);
    usedLines.add(item.line);
    result.items.push(item);
  }
  return result;
}
