/* @vitest-environment jsdom */
import { Loading } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { restorePropertyDescriptor } from "../../../test-helpers/property-descriptor.ts";
import { flush } from "../../../test-helpers/solid-settle.ts";
import { ChatDetailsDesktopComposition } from "./chat-details-session.tsx";
import type { ChatDetailsProps } from "./chat-details-types.ts";

function mountDetails(overrides: Partial<ChatDetailsProps>) {
  const animate = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    value: () => ({ cancel() {} }),
  });
  const props: ChatDetailsProps = {
    sessionKey: "agent:main:main",
    currentAgentId: "main",
    messages: [],
    selectedSession: { key: "agent:main:main", kind: "direct", sessionId: "home-1" },
    desktopPresentation: {
      peopleLabel: "People",
      outputsLabel: "Outputs",
      subagentsWorkingLabel: "Working",
    },
    progressCardInitialLoading: false,
    progressCard: {
      sessionKey: "agent:main:main",
      revision: 1,
      updatedAt: 1_800_000_000_000,
      steps: [
        { step: "Plan the week", status: "completed" },
        { step: "Book the dentist", status: "in_progress" },
      ],
    },
    ...overrides,
  };
  const view = mountSolid(() => (
    <Loading>
      <ChatDetailsDesktopComposition props={props} presented />
    </Loading>
  ));
  flush();
  onTestFinished(() => {
    view.unmount();
    restorePropertyDescriptor(Element.prototype, "animate", animate);
  });
  return view;
}

it("links Home Details to Activity, Now instead of listing task progress", () => {
  const onOpen = vi.fn();
  const view = mountDetails({ activityNow: { href: "/activity?view=now", onOpen } });
  expect(view.container.querySelector("openclaw-chat-details-progress")).toBeNull();
  const link = view.container.querySelector<HTMLAnchorElement>('a[href="/activity?view=now"]');
  expect(link?.textContent).toContain("See what is running now");
  link!.click();
  expect(onOpen).toHaveBeenCalledOnce();
});

it("keeps task progress in the Details of other conversations", () => {
  const view = mountDetails({ sessionKey: "agent:main:taxes" });
  expect(view.container.querySelector("openclaw-chat-details-progress")).not.toBeNull();
  expect(view.container.querySelector('a[href="/activity?view=now"]')).toBeNull();
});
