import { describe, expect, test } from "bun:test";
import { renderPacket } from "./render.ts";
import type { ClusterPayload, Packet } from "./types.ts";

function cluster(id: string, lanes: string[]): ClusterPayload {
  return {
    id,
    files: [`${id}.go`],
    lanes,
    tags: ["sql"],
    tokens: 10,
    compressed: {
      total_tokens: 10,
      dropped: [],
      files: [{ path: `${id}.go`, status: "modified", risk: 1, tokens: 10, patch: `+${id}` }],
    },
    relmap: {},
    hints: [{ file: `${id}.go`, line: 4, title: "hint-"+id, origin: "opengrep:x", evidence: "SELECT 1" }],
  };
}

describe("renderPacket", () => {
  test("includes every cluster with its static hints, whichever lanes it routes to", () => {
    const packet: Packet = {
      id: "p0",
      tokens: 20,
      lanes: ["correctness", "security"],
      clusters: [cluster("a", ["correctness"]), cluster("b", ["security"])],
    };
    const text = renderPacket(packet);
    for (const id of ["a", "b"]) {
      expect(text).toContain(`Cluster ${id}`);
      expect(text).toContain(`+${id}`);
      expect(text).toContain(`hint-${id}`);
    }
    expect(text).toContain("already candidates");
    expect(text).not.toContain("Static checks status");
  });

  test("tells finders which static checks did not run", () => {
    const text = renderPacket({
      id: "p1", tokens: 10, lanes: ["contracts"], clusters: [cluster("a", ["contracts"])],
      staticErrors: ["react-ts static: skip tsc/eslint (no node_modules in checkout)"],
    });
    expect(text).toContain("### Static checks status");
    expect(text).toContain("- react-ts static: skip tsc/eslint (no node_modules in checkout)");
  });
});
