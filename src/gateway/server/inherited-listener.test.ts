import { describe, expect, it } from "vitest";
import { GATEWAY_LISTEN_FD_ENV, resolveInheritedGatewayListenFd } from "./inherited-listener.js";

describe("resolveInheritedGatewayListenFd", () => {
  it("binds as before when no descriptor is passed", () => {
    expect(resolveInheritedGatewayListenFd({})).toBeUndefined();
    expect(resolveInheritedGatewayListenFd({ [GATEWAY_LISTEN_FD_ENV]: " " })).toBeUndefined();
  });

  it("reads the descriptor a supervisor passes", () => {
    expect(resolveInheritedGatewayListenFd({ [GATEWAY_LISTEN_FD_ENV]: "3" })).toBe(3);
    expect(resolveInheritedGatewayListenFd({ [GATEWAY_LISTEN_FD_ENV]: " 12 " })).toBe(12);
  });

  it.each(["0", "2", "-3", "3.5", "fd3", "0x3"])("refuses %s rather than guess", (value) => {
    expect(() => resolveInheritedGatewayListenFd({ [GATEWAY_LISTEN_FD_ENV]: value })).toThrow(
      GATEWAY_LISTEN_FD_ENV,
    );
  });
});
