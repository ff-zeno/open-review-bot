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
  test("includes only the kept clusters, plus their static hints", () => {
    const packet: Packet = {
      id: "p0",
      tokens: 20,
      lanes: ["correctness", "security"],
      clusters: [cluster("keep", ["correctness"]), cluster("skip", ["security"])],
    };
    const text = renderPacket(packet, ["keep"]);
    expect(text).toContain("Cluster keep");
    expect(text).toContain("+keep");
    expect(text).toContain("hint-keep");
    expect(text).toContain("already candidates");
    expect(text).not.toContain("Cluster skip");
    expect(text).not.toContain("hint-skip");
  });
});
