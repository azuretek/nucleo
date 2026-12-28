import { routeIdFromPath } from "../../app-route-paths.ts";

export const AUTOMATION_ITEM_REF_PATTERN = /^[A-Za-z0-9_-]{22}$/u;

export function automationItemRefFromHref(
  href: string,
  basePath: string,
  origin = globalThis.location.origin,
): string | undefined {
  const url = URL.parse(href, origin);
  const ref = url?.searchParams.get("item") ?? "";
  return url &&
    url.origin === origin &&
    AUTOMATION_ITEM_REF_PATTERN.test(ref) &&
    routeIdFromPath(url.pathname, basePath) === "chat"
    ? ref
    : undefined;
}
