import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { candidateId } from "../consolidate/candidates.ts";
import { parseAddedLines } from "../prepare/diff.ts";
import { candidatesFromOpenGrep, firstAddedLine, ruleIdFromCheckId } from "./opengrep.ts";

const PATCH = `diff --git a/integrations/providers/acme/delivery.go b/integrations/providers/acme/delivery.go
index 1111111..2222222 100644
--- a/integrations/providers/acme/delivery.go
+++ b/integrations/providers/acme/delivery.go
@@ -270,3 +270,8 @@ func readDeliveryResponseBody() {
  keep
+body, err := io.ReadAll(r)
+if err != nil {
+  return ""
+}
+// end
  keep
diff --git a/untouched.go b/untouched.go
index aaa..bbb 100644
--- a/untouched.go
+++ b/untouched.go
@@ -1,2 +1,2 @@
-old
+new
`;

function hit(over: Record<string, unknown> = {}) {
  return {
    check_id: "read-error-swallowed-as-empty",
    path: "integrations/providers/acme/delivery.go",
    start: { line: 274 },
    end: { line: 274 },
    extra: {
      message: "Read error is dropped and an empty/zero value is returned",
      severity: "WARNING",
      lines: "body, err := io.ReadAll(r)\nif err != nil {\n  return \"\"\n}\n// extra",
      metadata: {
        title: "Read error ignored and success reported",
        severity: "HIGH",
        category: "correctness",
        precise: true,
        source_issue: "correctness/I2",
        fix: "Return the read error.",
        agent_prompt: "Return the error to the caller.",
      },
    },
    ...over,
  };
}

describe("firstAddedLine", () => {
  const added = parseAddedLines(PATCH);
  const file = "integrations/providers/acme/delivery.go";

  test("keeps + lines; drops hunk context", () => {
    expect([...added[file]!].sort((a, b) => a - b)).toEqual([271, 272, 273, 274, 275]);
    expect(firstAddedLine(added, file, 274, 274)).toBe(274);
    expect(firstAddedLine(added, file, 270, 270)).toBeNull();
    expect(firstAddedLine(added, file, 269, 269)).toBeNull();
    expect(firstAddedLine(added, file, 276, 276)).toBeNull();
    expect(firstAddedLine(added, "missing.go", 1, 1)).toBeNull();
  });

  test("multi-line match is kept if any matched line is added", () => {
    expect(firstAddedLine(added, file, 270, 274)).toBe(271);
  });

  test("start 0 or null is dropped; line 1 on an added file is kept; end before start uses start", () => {
    expect(firstAddedLine(added, "untouched.go", 1, 1)).toBe(1);
    expect(firstAddedLine(added, "untouched.go", 0, 0)).toBeNull();
    expect(firstAddedLine(added, "untouched.go", null, 1)).toBeNull();
    expect(firstAddedLine(added, file, 274, 270)).toBe(274);
  });
});

describe("candidatesFromOpenGrep", () => {
  const added = parseAddedLines(PATCH);

  test("maps metadata, origin, evidence (3 lines), and stable id", () => {
    const [c] = candidatesFromOpenGrep({ results: [hit()] }, added);
    expect(c).toBeDefined();
    expect(c!.source).toBe("static");
    expect(c!.lane).toBe("static");
    expect(c!.origin).toBe("opengrep:read-error-swallowed-as-empty");
    expect(c!.severity).toBe("HIGH");
    expect(c!.category).toBe("correctness");
    expect(c!.confidence).toBe("high");
    expect(c!.file).toBe("integrations/providers/acme/delivery.go");
    expect(c!.line).toBe(274);
    expect(c!.title).toBe("Read error ignored and success reported");
    expect(c!.fix).toBe("Return the read error.");
    expect(c!.agent_prompt).toBe("Return the error to the caller.");
    expect(c!.evidence).toBe("body, err := io.ReadAll(r)\nif err != nil {\n  return \"\"");
    expect(c!.id).toBe(
      createHash("sha1")
        .update(`static\0opengrep:read-error-swallowed-as-empty\0${c!.file}\0${c!.line}\0${c!.title}`)
        .digest("hex")
        .slice(0, 12),
    );
    expect(c!.id).toBe(candidateId("static", c!.origin, c!.file, c!.line, c!.title));
  });

  test("strips dotted check_id prefix", () => {
    const [c] = candidatesFromOpenGrep(
      { results: [hit({ check_id: "rules.example.read-error-swallowed-as-empty" })] },
      added,
    );
    expect(c!.origin).toBe("opengrep:read-error-swallowed-as-empty");
    expect(ruleIdFromCheckId("a.b.c-id")).toBe("c-id");
  });

  test("drops hits whose match is only hunk context or outside the diff", () => {
    const results = [
      hit(),
      hit({
        check_id: "blank-assigned-parameter",
        path: "untouched.go",
        start: { line: 10 },
        end: { line: 10 },
        extra: {
          message: "silenced",
          metadata: { title: "off hunk", severity: "NIT", category: "hygiene", precise: true, fix: "x" },
          lines: "_ = message",
        },
      }),
      hit({
        path: "integrations/providers/acme/delivery.go",
        start: { line: 270 },
        end: { line: 270 },
        extra: {
          message: "context only",
          metadata: { title: "context", severity: "LOW", category: "hygiene", precise: false, fix: "x" },
          lines: "keep",
        },
      }),
    ];
    const cs = candidatesFromOpenGrep({ results }, added);
    expect(cs).toHaveLength(1);
    expect(cs[0]!.origin).toBe("opengrep:read-error-swallowed-as-empty");
  });

  test("keeps a match that starts on context if a later matched line is added", () => {
    const [c] = candidatesFromOpenGrep(
      {
        results: [
          hit({
            start: { line: 270 },
            end: { line: 274 },
          }),
        ],
      },
      added,
    );
    expect(c!.line).toBe(271);
  });

  test("imprecise rules are medium confidence; unknown severity falls back", () => {
    const [c] = candidatesFromOpenGrep(
      {
        results: [
          hit({
            extra: {
              message: "raw err",
              severity: "WARNING",
              lines: "Detail: err.Error()",
              metadata: {
                title: "Secret/URL in error detail returned to clients",
                category: "security",
                precise: false,
                fix: "sanitize",
              },
            },
          }),
        ],
      },
      added,
    );
    expect(c!.confidence).toBe("medium");
    expect(c!.severity).toBe("MEDIUM");
    expect(c!.category).toBe("security");
  });

  test("duplicate engine hits at the same file and line collapse", () => {
    const cs = candidatesFromOpenGrep({ results: [hit(), hit()] }, added);
    expect(cs).toHaveLength(1);
  });

  test("engine ERROR and CRITICAL without metadata severity are HIGH; unknown is LOW", () => {
    const errorHit = hit({
      extra: { message: "x", severity: "ERROR", lines: "body, err := io.ReadAll(r)", metadata: { title: "e" } },
    });
    const critHit = hit({
      extra: { message: "x", severity: "CRITICAL", lines: "body, err := io.ReadAll(r)", metadata: { title: "c" } },
    });
    const infoHit = hit({
      extra: { message: "x", severity: "INFO", lines: "body, err := io.ReadAll(r)", metadata: { title: "i" } },
    });
    expect(candidatesFromOpenGrep({ results: [errorHit] }, added)[0]!.severity).toBe("HIGH");
    expect(candidatesFromOpenGrep({ results: [critHit] }, added)[0]!.severity).toBe("HIGH");
    expect(candidatesFromOpenGrep({ results: [infoHit] }, added)[0]!.severity).toBe("LOW");
  });

  test("metadata severity and category win; unknown category is hygiene; precise string is high", () => {
    const [nit] = candidatesFromOpenGrep(
      {
        results: [
          hit({
            extra: {
              message: "x",
              severity: "WARNING",
              lines: "body, err := io.ReadAll(r)",
              metadata: { title: "n", severity: "NIT", category: "runtime", precise: "true" },
            },
          }),
        ],
      },
      added,
    );
    expect(nit!.severity).toBe("NIT");
    expect(nit!.category).toBe("runtime");
    expect(nit!.confidence).toBe("high");

    const sev = (severity: string) =>
      candidatesFromOpenGrep(
        {
          results: [
            hit({
              extra: {
                message: "x",
                severity: "WARNING",
                lines: "body, err := io.ReadAll(r)",
                metadata: { title: severity, severity },
              },
            }),
          ],
        },
        added,
      )[0]!.severity;
    expect(sev("CRITICAL")).toBe("CRITICAL");
    expect(sev("LOW")).toBe("LOW");
    expect(sev("MEDIUM")).toBe("MEDIUM");

    const [unknown] = candidatesFromOpenGrep(
      {
        results: [
          hit({
            extra: {
              message: "x",
              severity: "WARNING",
              lines: "body, err := io.ReadAll(r)",
              metadata: { title: "u", category: "not-a-category" },
            },
          }),
        ],
      },
      added,
    );
    expect(unknown!.category).toBe("hygiene");
  });

  test("empty message falls back to the rule id; a trailing-dot check_id keeps the full id", () => {
    expect(ruleIdFromCheckId("foo.")).toBe("foo.");
    const [c] = candidatesFromOpenGrep(
      {
        results: [
          hit({
            check_id: "rules.demo.",
            extra: { message: "", severity: "WARNING", lines: "body, err := io.ReadAll(r)", metadata: {} },
          }),
        ],
      },
      added,
    );
    expect(c!.title).toBe("rules.demo.");
    expect(c!.origin).toBe("opengrep:rules.demo.");
    expect(c!.problem).toBe("rules.demo.");
  });

  test("a one-character check_id suffix is kept", () => {
    expect(ruleIdFromCheckId("pkg.x")).toBe("x");
  });

  test("accepts a top-level array of hits; empty metadata strings fall back", () => {
    const [c] = candidatesFromOpenGrep(
      [
        hit({
          extra: {
            message: "from message",
            severity: "WARNING",
            lines: "body, err := io.ReadAll(r)",
            metadata: { title: "", fix: "" },
          },
        }),
      ],
      added,
    );
    expect(c!.title).toBe("from message");
    expect(c!.fix).toBe("");
  });

  test("non-object payloads yield no candidates; extra categories pass through", () => {
    expect(candidatesFromOpenGrep(null, added)).toEqual([]);
    expect(candidatesFromOpenGrep("nope", added)).toEqual([]);
    expect(candidatesFromOpenGrep({ results: null }, added)).toEqual([]);
    for (const category of ["contracts", "tests", "docs", "data", "deploy"] as const) {
      const [c] = candidatesFromOpenGrep(
        {
          results: [
            hit({
              extra: {
                message: "x",
                severity: "WARNING",
                lines: "body, err := io.ReadAll(r)",
                metadata: { title: "t", category },
              },
            }),
          ],
        },
        added,
      );
      expect(c!.category).toBe(category);
      expect(c!.title).toBe("t");
    }
  });
});
