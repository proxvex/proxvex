import { describe, it, expect } from "vitest";
import {
  decideJwtAccess,
  hasProjectRole,
} from "@src/webapp/webapp-auth-middleware.mjs";

const claim = (roles: string[]) => ({
  sub: "u1",
  "urn:zitadel:iam:org:project:123:roles": Object.fromEntries(
    roles.map((r) => [r, { org: "x" }]),
  ),
});

const cfg = { requiredRole: "admin", stackRefreshRole: "stack-refresh" };

describe("hasProjectRole", () => {
  it("finds roles in both Zitadel claim forms", () => {
    expect(hasProjectRole(claim(["admin"]), "admin")).toBe(true);
    expect(
      hasProjectRole(
        { "urn:zitadel:iam:org:project:roles": { admin: {} } },
        "admin",
      ),
    ).toBe(true);
    expect(hasProjectRole(claim(["stack-refresh"]), "admin")).toBe(false);
  });
});

describe("decideJwtAccess", () => {
  it("admin may call anything", () => {
    expect(decideJwtAccess(claim(["admin"]), cfg, "GET", "/api/stacks")).toEqual({ allow: true });
  });

  it("stack-refresh may POST refresh-preview and refresh", () => {
    const p = claim(["stack-refresh"]);
    expect(decideJwtAccess(p, cfg, "POST", "/api/stack/app_heimvio_yellow/refresh").allow).toBe(true);
    expect(decideJwtAccess(p, cfg, "POST", "/api/stack/app_heimvio_yellow/refresh-preview").allow).toBe(true);
  });

  it("stack-refresh may not read stacks or call other endpoints", () => {
    const p = claim(["stack-refresh"]);
    for (const [m, path] of [
      ["GET", "/api/stacks"],
      ["GET", "/api/stack/app_heimvio_yellow"],
      ["POST", "/api/stacks"],
      ["GET", "/api/stack/x/refresh"],
      ["POST", "/api/stack/x/y/refresh"],
      ["POST", "/api/ubuntupve/ve-configuration/heimvio"],
    ] as const) {
      expect(decideJwtAccess(p, cfg, m, path).allow).toBe(false);
    }
  });

  it("stack-refresh stays scoped when no required role is configured", () => {
    const p = claim(["stack-refresh"]);
    const noReq = { stackRefreshRole: "stack-refresh" };
    expect(decideJwtAccess(p, noReq, "GET", "/api/stacks").allow).toBe(false);
    expect(decideJwtAccess(p, noReq, "POST", "/api/stack/s/refresh").allow).toBe(true);
  });

  it("keeps the old behaviour for tokens without roles", () => {
    expect(decideJwtAccess({ sub: "u" }, cfg, "GET", "/api/stacks")).toEqual({
      allow: false,
      error: "Required role: 'admin'",
    });
    expect(decideJwtAccess({ sub: "u" }, { stackRefreshRole: "stack-refresh" }, "GET", "/api/stacks").allow).toBe(true);
  });

  it("scoped role can be turned off", () => {
    expect(decideJwtAccess(claim(["stack-refresh"]), { requiredRole: "admin" }, "POST", "/api/stack/s/refresh").allow).toBe(false);
  });
});
