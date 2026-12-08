import { describe, expect, it, vi } from "vitest";
import { createSessionEventSubscriptionOwner } from "./session-event-subscription.ts";

function createOwner() {
  return createSessionEventSubscriptionOwner({
    isCurrent: () => true,
    onError: () => {},
    retryDelayMs: () => null,
  });
}

describe("session event subscription", () => {
  it("sends one broad observer request per client connection for every owner", async () => {
    const client = {
      connectionGeneration: 1,
      request: vi.fn(async () => ({ subscribed: true })),
    };
    const roster = createOwner();
    const agents = createOwner();
    // SAFETY: the owner reads only request and connectionGeneration from its client.
    const scope = { client, epoch: 1 } as unknown as Parameters<typeof roster.ensure>[0];

    await Promise.all([roster.ensure(scope), agents.ensure(scope)]);
    expect(client.request).toHaveBeenCalledTimes(1);

    const later = createOwner();
    await later.ensure(scope);
    expect(client.request).toHaveBeenCalledTimes(1);

    client.connectionGeneration = 2;
    roster.reset();
    await roster.ensure({ ...scope, epoch: 2 });
    expect(client.request).toHaveBeenCalledTimes(2);
  });

  it("asks again after a refused acknowledgement", async () => {
    const client = {
      connectionGeneration: 1,
      request: vi
        .fn<() => Promise<{ subscribed: boolean }>>()
        .mockResolvedValueOnce({ subscribed: false })
        .mockResolvedValue({ subscribed: true }),
    };
    const first = createOwner();
    const second = createOwner();
    // SAFETY: the owner reads only request and connectionGeneration from its client.
    const scope = { client, epoch: 1 } as unknown as Parameters<typeof first.ensure>[0];

    await first.ensure(scope);
    await second.ensure(scope);

    expect(client.request).toHaveBeenCalledTimes(2);
  });
});
