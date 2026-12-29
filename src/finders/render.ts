import type { RelatedSymbol } from "../context/types.ts";
import type { ClusterPayload, Packet, StaticHint } from "./types.ts";

function fence(text: string): string {
  return `\`\`\`\n${text.replace(/```/g, "``\\`")}\n\`\`\``;
}

function hintLine(h: StaticHint): string {
  const loc = h.line == null ? h.file : `${h.file}:${h.line}`;
  const ev = h.evidence.trim().length > 0 ? ` — ${h.evidence.trim().split("\n")[0]}` : "";
  return `- ${loc} [${h.origin}] ${h.title}${ev}`;
}

function symbolBlock(s: RelatedSymbol): string {
  const callers = s.callers
    .slice(0, 12)
    .map(l => `${l.file}:${l.line}${l.symbol ? ` ${l.symbol}` : ""}`)
    .join(", ");
  const callees = s.callees
    .slice(0, 12)
    .map(l => `${l.file}:${l.line}${l.symbol ? ` ${l.symbol}` : ""}`)
    .join(", ");
  const lines = [`- ${s.kind} \`${s.symbol}\``];
  if (callers.length > 0) lines.push(`  callers: ${callers}`);
  if (callees.length > 0) lines.push(`  callees: ${callees}`);
  for (const sn of s.snippets) {
    lines.push(`  snippet ${sn.loc.file}:${sn.loc.line}`);
    lines.push(fence(sn.text));
  }
  return lines.join("\n");
}

export function renderCluster(cluster: ClusterPayload): string {
  const parts = [
    `## Cluster ${cluster.id}`,
    `Tags: ${cluster.tags.join(", ") || "(none)"}`,
    `Files: ${cluster.files.join(", ") || "(none)"}`,
    "",
    "### Compressed diff",
  ];
  if (cluster.compressed.files.length === 0) {
    parts.push("(none kept)");
  } else {
    for (const f of cluster.compressed.files) {
      parts.push(`#### ${f.path} (${f.status}, ${f.tokens} tok)`);
      parts.push(fence(f.patch));
    }
  }
  if (cluster.compressed.dropped.length > 0) {
    parts.push("Dropped: " + cluster.compressed.dropped.map(d => `${d.path} (${d.reason})`).join(", "));
  }
  const relFiles = Object.entries(cluster.relmap);
  if (relFiles.some(([, syms]) => syms.length > 0)) {
    parts.push("", "### Related code");
    for (const [file, syms] of relFiles) {
      if (syms.length === 0) continue;
      parts.push(`#### ${file}`);
      for (const s of syms) parts.push(symbolBlock(s));
    }
  }
  if (cluster.hints.length > 0) {
    parts.push("", "### Static hints (already candidates — do not restate)");
    for (const h of cluster.hints) parts.push(hintLine(h));
  }
  return parts.join("\n");
}

/**
 * The packet body shared by every lane: all of its clusters, with no lane-specific text. Every lane of a packet gets
 * byte-identical text, so the prompt prefix up to the end of the packet is shared and provider prompt caches hit on
 * every lane after the first. A lane's own clusters and instructions go after the packet (see runPass).
 */
export function renderPacket(packet: Packet): string {
  const body = packet.clusters.map(renderCluster).join("\n\n");
  const staticStatus = packet.staticErrors && packet.staticErrors.length > 0
    ? [
        "",
        "### Static checks status",
        "Some static checks did not run:",
        ...packet.staticErrors.map(e => `- ${e}`),
        "Do not assume those tools caught defects in this packet.",
      ]
    : [];
  return [`# Finder packet ${packet.id}`, "", "Context is complete. You have no tools. Review only this packet.", ...staticStatus, "", body].join("\n");
}
