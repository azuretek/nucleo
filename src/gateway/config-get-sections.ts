import { isPlainObject } from "../infra/plain-object.js";

/** Projections of the config that hold one value per top-level section. */
const SECTION_PROJECTIONS = new Set([
  "parsed",
  "sourceConfig",
  "resolved",
  "runtimeConfig",
  "config",
]);
// The raw file text and include ownership describe the whole file, so a section read never carries them.
const WHOLE_FILE_FIELDS = new Set([
  "raw",
  "includedPaths",
  "includeProvenance",
  "agentRosterIncludeOwned",
  "bindingsIncludeOwned",
]);

export type ConfigGetSectionsResponse = Record<string, unknown> & {
  raw: null;
  partial: true;
  sections: string[];
};

function pickSections(value: unknown, wanted: ReadonlySet<string>): unknown {
  if (!isPlainObject(value)) {
    return value;
  }
  return Object.fromEntries(Object.entries(value).filter(([key]) => wanted.has(key)));
}

/**
 * Narrows an already redacted config.get response to the requested top-level sections.
 * The result is marked partial and carries no raw text, so it can never be saved as the whole config.
 */
export function projectConfigGetSections(
  response: Readonly<Record<string, unknown>>,
  sections: readonly string[],
): ConfigGetSectionsResponse {
  const wanted = new Set(sections);
  const projected: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(response)) {
    if (WHOLE_FILE_FIELDS.has(key)) {
      continue;
    }
    projected[key] = SECTION_PROJECTIONS.has(key) ? pickSections(value, wanted) : value;
  }
  return { ...projected, raw: null, partial: true, sections: [...wanted] };
}
