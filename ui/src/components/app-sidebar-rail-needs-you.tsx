import type { JSX } from "@solidjs/web";
import { useOptionalApplication } from "../lib/reactive/context.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { needsYouSource } from "../pages/activity/needs-you-source.ts";

// Loaded once the rail draws, so the Needs you owner and its reads stay off the boot path.

/**
 * Supplies the Needs you count to the rail's Activity entry. It reads the one owner the People
 * view's Activity entry and the Needs you strip share, so it adds no Gateway read of its own.
 */
export function RailNeedsYou(props: { render: (count: () => number) => JSX.Element }): JSX.Element {
  const app = useOptionalApplication();
  const needsYou =
    app && projectOwner(needsYouSource(app), (source) => source.items.length, Object.is);
  const count = () => needsYou?.read() ?? 0;
  return <>{props.render(count)}</>;
}
