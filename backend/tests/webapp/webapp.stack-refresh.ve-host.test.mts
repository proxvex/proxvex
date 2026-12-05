import { describe, it, expect, beforeEach, afterEach } from "vitest";
import request from "supertest";
import express from "express";
import { ApiUri } from "@src/types.mjs";
import {
  createWebAppTestSetup,
  type WebAppTestSetup,
} from "../helper/webapp-test-helper.mjs";

describe("Stack refresh: VE host selection", () => {
  let app: express.Application;
  let setup: WebAppTestSetup;
  const stackId = "music_Refresh";

  beforeEach(async () => {
    setup = await createWebAppTestSetup(import.meta.url);
    app = setup.app;
    await request(app)
      .post(ApiUri.Stacks)
      .send({
        name: "Refresh",
        stacktype: "music",
        entries: [{ name: "artist", value: "old" }],
      })
      .expect(200);
  });

  afterEach(() => {
    setup.cleanup();
  });

  const previewUrl = () =>
    ApiUri.StackRefreshPreview.replace(":id", encodeURIComponent(stackId));
  const applyUrl = () =>
    ApiUri.StackRefreshApply.replace(":id", encodeURIComponent(stackId));

  it("rejects an unknown veHost on preview with 404", async () => {
    const res = await request(app)
      .post(previewUrl())
      .send({ varName: "artist", veHost: "no-such-host" });
    expect(res.status).toBe(404);
    expect(res.body.error).toContain("Unknown VE host: no-such-host");
  });

  it("rejects an unknown veHost on apply with 404 and keeps the value", async () => {
    const res = await request(app)
      .post(applyUrl())
      .send({ varName: "artist", newValue: "new", veHost: "ve_no-such-host" });
    expect(res.status).toBe(404);
    expect(setup.ctx.getStack(stackId)?.entries).toEqual([
      { name: "artist", value: "old" },
    ]);
  });

  it("rejects a non-string veHost with 400", async () => {
    const res = await request(app)
      .post(previewUrl())
      .send({ varName: "artist", veHost: 42 });
    expect(res.status).toBe(400);
  });

  it("without veHost and without a current context, hints at veHost", async () => {
    const res = await request(app)
      .post(previewUrl())
      .send({ varName: "artist" });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("pass veHost");
  });
});
