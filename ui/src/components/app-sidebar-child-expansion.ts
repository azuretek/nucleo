import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";

type SidebarExpansionMode = "collapsed-by-user" | "expanded-by-user" | "expanded-fully";

type SidebarExpansionScope = { agentId: string; connectionIdentity: unknown };

/** Where a person's explicit open and closed choices are kept beyond this page. */
export type SidebarChildExpansionPersistence = {
  get(key: string): boolean | undefined;
  set(key: string, expanded: boolean): void;
};

/** Parent disclosure state: explicit choices and the path to the selected session. */
export class SidebarChildExpansion {
  readonly #modes = new Map<string, SidebarExpansionMode | "revealed">();
  /** A saved choice wins over this page's own modes, so a change from another device applies. */
  persistence: SidebarChildExpansionPersistence | null = null;
  #restoredPending = false;
  #activeSessionKey: string | null = null;
  readonly #revealedPaths = new Set<string>();
  selectedRootKey: string | null = null;

  constructor(private readonly onChange: () => void) {}

  /** Opens a projection pass; a scope change drops state unless a snapshot handoff is pending. */
  beginPass(
    input: SidebarExpansionScope & {
      selectedSessionKey: string | null;
      rows: readonly SidebarRecentSession[];
      referencedRows?: readonly SidebarRecentSession[];
    },
    previous: SidebarExpansionScope | null,
  ): void {
    const scopeChanged =
      previous !== null &&
      (previous.agentId !== input.agentId ||
        previous.connectionIdentity !== input.connectionIdentity);
    if (scopeChanged || this.#activeSessionKey !== input.selectedSessionKey) {
      this.#activeSessionKey = input.selectedSessionKey;
      this.#revealedPaths.clear();
    }
    if (scopeChanged && !this.#restoredPending) {
      this.#modes.clear();
    }
    this.#restoredPending = false;
    const reveal = (row: SidebarRecentSession): boolean => {
      if (row.visuallyActive) {
        return true;
      }
      if (!row.children.some(reveal)) {
        return false;
      }
      if (this.revealOnce("session:" + row.key) && !this.isExpanded(row.key)) {
        this.#modes.set(row.key, "revealed");
      }
      return true;
    };
    const selected = input.rows.find(reveal);
    const referenced = input.referencedRows?.find(reveal);
    this.selectedRootKey = selected?.key ?? referenced?.key ?? null;
  }

  revealOnce(key: string): boolean {
    if (this.#revealedPaths.has(key)) {
      return false;
    }
    this.#revealedPaths.add(key);
    return true;
  }

  keys(): string[] {
    return [...this.#modes.keys()];
  }

  delete(key: string): void {
    this.#modes.delete(key);
  }

  isExpanded(key: string, cachedSelectedPath = false): boolean {
    const mode = this.#modes.get(key);
    if (cachedSelectedPath || mode === "revealed") {
      return true;
    }
    return this.persistence?.get(key) ?? (mode !== undefined && mode !== "collapsed-by-user");
  }

  isFullyShown(key: string): boolean {
    return this.#modes.get(key) === "expanded-fully";
  }

  capture(key: string): SidebarExpansionMode | undefined {
    const mode = this.#modes.get(key);
    return mode === "revealed" ? undefined : mode;
  }

  restore(
    rows: readonly { key: string; childrenDisplayMode?: SidebarExpansionMode | "expanded" }[],
  ): void {
    this.#revealedPaths.clear();
    this.#modes.clear();
    for (const { key, childrenDisplayMode: mode } of rows) {
      // Older snapshots cannot tell whether a plain expansion was user-initiated.
      if (mode !== undefined && mode !== "expanded") {
        this.#modes.set(key, mode);
      }
    }
    // The first authoritative projection changes the connection scope; these
    // admitted modes belong to that handoff, not the preceding empty projection.
    this.#restoredPending = this.#modes.size > 0;
    this.onChange();
  }

  toggle(key: string): { expanded: boolean } {
    this.onChange();
    if (this.isExpanded(key)) {
      this.#modes.set(key, "collapsed-by-user");
      this.persistence?.set(key, false);
      return { expanded: false };
    }
    this.#modes.set(key, "expanded-by-user");
    this.persistence?.set(key, true);
    return { expanded: true };
  }

  showMore(key: string): void {
    if (this.isExpanded(key)) {
      this.#modes.set(key, "expanded-fully");
      this.onChange();
    }
  }
}
