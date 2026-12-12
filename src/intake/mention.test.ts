import { describe, expect, test } from "bun:test";
import { isTriggerAuthor, mentionHandles, parseMention } from "./mention.ts";

const handles = mentionHandles("flux-review", "flux-review[bot]");

describe("mentionHandles", () => {
  test("includes the configured handle and bot login", () => {
    expect(handles.map(h => h.toLowerCase()).sort()).toEqual(["flux-review", "flux-review[bot]"]);
  });
});

describe("parseMention", () => {
  test("@flux-review review is incremental", () => {
    expect(parseMention("please @flux-review review this", handles)).toBe("review");
  });

  test("@flux-review full review is full", () => {
    expect(parseMention("@flux-review full review", handles)).toBe("full");
  });

  test("matches the handle and bot login case-insensitively", () => {
    expect(parseMention("@FLUX-REVIEW review", handles)).toBe("review");
    expect(parseMention("cc @Flux-Review[bot] full review", handles)).toBe("full");
  });

  test("full wins when both forms appear", () => {
    expect(parseMention("@flux-review review\n@flux-review full review", handles)).toBe("full");
  });

  test("@flux review is ignored", () => {
    expect(parseMention("@flux review", handles)).toBeNull();
  });

  test("@flux-reviewer review is ignored", () => {
    expect(parseMention("@flux-reviewer review", handles)).toBeNull();
  });

  test("does not match a longer login or reviewer", () => {
    expect(parseMention("@fluxion review", handles)).toBeNull();
    expect(parseMention("@flux-review reviewer", handles)).toBeNull();
  });
});

describe("isTriggerAuthor", () => {
  test("any human commenter may start a review", () => {
    expect(isTriggerAuthor({ user: "ada", user_type: "User", botLogin: "flux-review[bot]" })).toBe(true);
    // Names that only resemble the bot are humans.
    expect(isTriggerAuthor({ user: "bot-builder", user_type: "User", botLogin: "flux-review[bot]" })).toBe(true);
    expect(isTriggerAuthor({ user: "flux-review", user_type: "User", botLogin: "flux-review[bot]" })).toBe(true);
  });

  test("bots and our own login are excluded, each on its own", () => {
    expect(isTriggerAuthor({ user: "renovate", user_type: "Bot" })).toBe(false);
    expect(isTriggerAuthor({ user: "other[bot]", user_type: "User" })).toBe(false);
    expect(isTriggerAuthor({ user: "Other[BOT]", user_type: "User" })).toBe(false);
    expect(isTriggerAuthor({ user: "Flux-Review-App", user_type: "User", botLogin: "flux-review-app" })).toBe(false);
  });
});
