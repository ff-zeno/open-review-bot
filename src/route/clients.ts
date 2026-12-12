import {
  CRITICALITY_LEVELS,
  JEV_USD_PER_INPUT_TOKEN,
  MERCURY_USD_PER_INPUT_TOKEN,
  OPENAI_LUNA_USD_PER_INPUT_TOKEN,
  type Criticality,
  type DecideInput,
  type DecideOutput,
  type DecisionClient,
  type RouteFetch,
  type TokenUsage,
} from "./types.ts";

const JEV_URL = "https://api.typesafe.ai/v1/systemone";
const JEV_MODEL = "jev-latest";
const OPENAI_URL = "https://api.openai.com/v1/decisions";
const OPENAI_MODEL = "gpt-6-luna";
const MERCURY_URL = "https://api.inceptionlabs.ai/v1/decisions";
const MERCURY_MODEL = "mercury-decide";
const TIMEOUT_MS = 10_000;
const MAX_ATTEMPTS = 3;
const TAG_THRESHOLD = 0.5;

const TAG_INSTRUCTIONS: Record<string, string> = {
  auth: "Does this changed code involve authentication, authorization, sessions, or identity?",
  secrets: "Does this changed code handle secrets, tokens, credentials, or cryptographic material?",
  money: "Does this changed code touch billing, payments, ledger balances, or money movement?",
  sql: "Does this changed code involve SQL, migrations, query builders, or database repositories?",
  concurrency: "Does this changed code introduce or modify goroutines, channels, mutexes, or other concurrency?",
  "external-api": "Does this changed code call an external HTTP/RPC API or webhook provider?",
  "schema-proto": "Does this changed code modify protobuf, OpenAPI/swagger, or other API schema contracts?",
  deploy: "Does this changed code touch deploy manifests, CI, Docker, Helm, or shell install scripts?",
  "tests-only": "Is this cluster only test code, with no production behavior change?",
  "docs-only": "Is this cluster only documentation, with no production or test code?",
};

const CRITICALITY_INSTRUCTIONS =
  "How costly would it be if a bug in this changed code slipped through review? Rate by what the changed code can affect in production: auth, money, data loss, security boundaries, concurrency, and external side effects rank high; internal tooling, tests, and docs rank low.";

/** One description per CRITICALITY_LEVELS entry, lowest first. */
const CRITICALITY_CRITERIA: readonly [string, string, string, string] = [
  "Low: tests, docs, generated code, logging, comments, or internal refactors with no behavior change; a missed bug costs little.",
  "Medium: production logic with contained impact; a bug gives wrong results or errors in one feature and is recoverable, with no auth, money, data-integrity, or external side effects.",
  "High: a bug could corrupt, drop, or mis-report persisted data or reported numbers, break an external integration or its side effects (third-party API calls, webhooks), race under concurrency, or take a service down.",
  "Critical: a bug could bypass authentication or authorization, cross a tenant or security boundary, leak secrets or credentials, charge or pay money wrongly, or destroy data irreversibly.",
];

/** Map a probability-weighted level index (0 = low … 3 = critical) onto the cluster fields. */
function criticalityFromScore(score: number, confidence: number | undefined): Criticality {
  const top = CRITICALITY_LEVELS.length - 1;
  const s = Math.min(top, Math.max(0, score));
  const out: Criticality = { level: CRITICALITY_LEVELS[Math.round(s)]!, p: s / top };
  if (confidence != null) out.confidence = confidence;
  return out;
}

function scoreAnswer(label: string, ans: unknown): Criticality {
  if (ans == null || typeof ans !== "object" || Array.isArray(ans) || !("score" in ans)) {
    throw new Error(`${label}: missing criticality score`);
  }
  const score = finiteNumber(ans.score);
  if (score == null) throw new Error(`${label}: missing criticality score`);
  const confidence = "confidence" in ans ? finiteNumber(ans.confidence) : undefined;
  return criticalityFromScore(score, confidence);
}

function finiteNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function usageOf(raw: unknown): TokenUsage {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    return { input_tokens: 0, output_tokens: 0 };
  }
  const input_tokens =
    "input_tokens" in raw ? finiteNumber(raw.input_tokens) : "prompt_tokens" in raw ? finiteNumber(raw.prompt_tokens) : undefined;
  const output_tokens =
    "output_tokens" in raw
      ? finiteNumber(raw.output_tokens)
      : "completion_tokens" in raw
        ? finiteNumber(raw.completion_tokens)
        : undefined;
  return { input_tokens: input_tokens ?? 0, output_tokens: output_tokens ?? 0 };
}

function clusterState(input: DecideInput): { text: string; json: Record<string, unknown> } {
  const files = input.files.map(f => `${f.path} +${f.added} -${f.removed}`);
  const json = {
    cluster: input.id,
    files: input.files,
    diff: input.patch,
  };
  const text = `Cluster: ${input.id}\nFiles:\n${files.join("\n")}\nDiff:\n${input.patch}`;
  return { text, json };
}

type SystemOneQuestion =
  | { type: "noul"; instructions: string }
  | { type: "score"; instructions: string; criteria: string[] };

function noulQuestions(tags: readonly string[]): Record<string, { type: "noul"; instructions: string }> {
  if (tags.length === 0) return {};
  const questions: Record<string, { type: "noul"; instructions: string }> = {
    frontier: {
      type: "noul",
      instructions:
        "Does this cluster need a frontier (expensive) finder because it is high-risk (auth, secrets, money, or equivalent)?",
    },
  };
  for (const tag of tags) {
    questions[`tag_${tag}`] = {
      type: "noul",
      instructions: TAG_INSTRUCTIONS[tag] ?? `Does this cluster involve the risk tag ${tag}?`,
    };
  }
  return questions;
}

/** Jev and Mercury share the System One `{ state, questions }` map; criticality joins the same request. */
function systemOneQuestions(input: DecideInput): Record<string, SystemOneQuestion> {
  const questions: Record<string, SystemOneQuestion> = noulQuestions(input.tags);
  if (input.criticality) {
    questions.criticality = { type: "score", instructions: CRITICALITY_INSTRUCTIONS, criteria: [...CRITICALITY_CRITERIA] };
  }
  return questions;
}

function fromNouls(
  tags: readonly string[],
  nouls: Record<string, number>,
): DecideOutput {
  const present: string[] = [];
  if (tags.length === 0) return { tags: present, frontier: false, confidence: 1, usage: { input_tokens: 0, output_tokens: 0 } };
  let conf = 1;
  for (const tag of tags) {
    const p = nouls[`tag_${tag}`];
    if (p == null || !Number.isFinite(p)) throw new Error(`decision missing noul for tag ${tag}`);
    const c = p >= 0.5 ? p : 1 - p;
    if (c < conf) conf = c;
    if (p >= TAG_THRESHOLD) present.push(tag);
  }
  const fp = nouls.frontier;
  if (fp == null || !Number.isFinite(fp)) throw new Error("decision missing noul for frontier");
  const fc = fp >= 0.5 ? fp : 1 - fp;
  if (fc < conf) conf = fc;
  return { tags: present, frontier: fp >= TAG_THRESHOLD, confidence: conf, usage: { input_tokens: 0, output_tokens: 0 } };
}

function decideNoulPayload(label: string, input: DecideInput, payload: unknown): DecideOutput {
  if (payload == null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error(`${label}: malformed response`);
  }
  if (!("answers" in payload)) throw new Error(`${label}: malformed response`);
  const answers = payload.answers;
  if (answers == null || typeof answers !== "object" || Array.isArray(answers)) {
    throw new Error(`${label}: malformed response`);
  }
  const nouls: Record<string, number> = {};
  for (const [id, ans] of Object.entries(answers)) {
    if (ans == null || typeof ans !== "object" || Array.isArray(ans) || !("noul" in ans)) continue;
    const n = finiteNumber(ans.noul);
    if (n != null) nouls[id] = n;
  }
  const out = fromNouls(input.tags, nouls);
  if (input.criticality) out.criticality = scoreAnswer(label, "criticality" in answers ? answers.criticality : undefined);
  out.usage = usageOf("usage" in payload ? payload.usage : undefined);
  return out;
}

async function postJson(
  fetchImpl: RouteFetch,
  url: string,
  apiKey: string,
  body: unknown,
): Promise<unknown> {
  let last: Error | undefined;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: timeout,
      });
    } catch (e) {
      last = e instanceof Error ? e : new Error(String(e));
      if (attempt + 1 >= MAX_ATTEMPTS) throw last;
      await Bun.sleep(500 * 2 ** attempt);
      continue;
    }
    if (res.ok) return await res.json();
    const text = await res.text();
    last = new Error(`HTTP ${res.status}: ${text.slice(0, 500)}`);
    const transient = res.status === 408 || res.status === 429 || res.status >= 500;
    if (!transient || attempt + 1 >= MAX_ATTEMPTS) throw last;
    await Bun.sleep(500 * 2 ** attempt);
  }
  throw last ?? new Error("request failed");
}

export function createJevClient(opts: {
  apiKey?: string;
  fetch?: RouteFetch;
  env?: Record<string, string | undefined>;
}): DecisionClient {
  const env = opts.env ?? process.env;
  const apiKey = opts.apiKey ?? env.JEV_API_KEY ?? env.TYPESAFE_API_KEY ?? env.FLUX_REVIEW_TYPESAFE_API_KEY;
  if (!apiKey) throw new Error("JEV_API_KEY is not set");
  const fetchImpl = opts.fetch ?? fetch;
  return {
    id: "jev",
    async decide(input: DecideInput): Promise<DecideOutput> {
      const questions = systemOneQuestions(input);
      const { json } = clusterState(input);
      const payload = await postJson(fetchImpl, JEV_URL, apiKey, {
        model: JEV_MODEL,
        state: json,
        questions,
      });
      return decideNoulPayload("jev", input, payload);
    },
  };
}

export function decisionsKey(env: Record<string, string | undefined>): string | undefined {
  return env.OPENAI_API_KEY?.trim() || env.OPENAI_DECISIONS_API_KEY?.trim() || env.FLUX_REVIEW_OPENAI_DECISIONS_API_KEY?.trim();
}

export function createOpenAIClient(opts: {
  apiKey?: string;
  fetch?: RouteFetch;
  env?: Record<string, string | undefined>;
}): DecisionClient {
  const env = opts.env ?? process.env;
  const apiKey = opts.apiKey ?? decisionsKey(env);
  if (!apiKey) throw new Error("OPENAI_API_KEY is not set");
  const fetchImpl = opts.fetch ?? fetch;
  return {
    id: "openai",
    async decide(input: DecideInput): Promise<DecideOutput> {
      const qmap = input.predicates
        ? Object.fromEntries(Object.entries(input.predicates).map(([name, instructions]) => [name, { instructions }]))
        : noulQuestions(input.tags);
      const questions: Record<string, unknown>[] = Object.entries(qmap).map(([name, q]) => ({
        type: "predicate",
        name,
        instructions: input.predicates?.[name] ?? q.instructions,
      }));
      if (input.criticality) {
        questions.push({
          type: "score",
          name: "criticality",
          instructions: CRITICALITY_INSTRUCTIONS,
          levels: CRITICALITY_LEVELS.map((label, i) => ({ label, description: CRITICALITY_CRITERIA[i] })),
        });
      }
      const { text } = clusterState(input);
      const payload = await postJson(fetchImpl, OPENAI_URL, apiKey, {
        model: OPENAI_MODEL,
        input: text,
        questions,
      });
      if (payload == null || typeof payload !== "object" || Array.isArray(payload)) {
        throw new Error("openai: malformed response");
      }
      if (!("answers" in payload) || !Array.isArray(payload.answers)) throw new Error("openai: malformed response");
      const nouls: Record<string, number> = {};
      let criticality: unknown;
      for (const entry of payload.answers) {
        if (entry == null || typeof entry !== "object" || Array.isArray(entry)) continue;
        if (!("name" in entry) || typeof entry.name !== "string") continue;
        const name = entry.name;
        if ("type" in entry && entry.type === "refusal") throw new Error(`openai: refused ${name}`);
        if ("type" in entry && entry.type === "predicate" && "probability" in entry) {
          const p = finiteNumber(entry.probability);
          if (p != null) nouls[name] = p;
        }
        if (name === "criticality" && "type" in entry && entry.type === "score") criticality = entry;
      }
      if (input.predicates) {
        for (const name of Object.keys(input.predicates)) {
          const p = nouls[name];
          if (p == null || p < 0 || p > 1) throw new Error(`openai: missing or invalid predicate ${name}`);
        }
      }
      const out = input.predicates
        ? { tags: input.tags.filter(tag => (nouls[tag] ?? 0) >= TAG_THRESHOLD), frontier: false, confidence: 1, usage: { input_tokens: 0, output_tokens: 0 } } as DecideOutput
        : fromNouls(input.tags, nouls);
      out.probabilities = nouls;
      if (input.criticality) out.criticality = scoreAnswer("openai", criticality);
      out.usage = usageOf("usage" in payload ? payload.usage : undefined);
      return out;
    },
  };
}

export function createMercuryClient(opts: {
  apiKey?: string;
  fetch?: RouteFetch;
  env?: Record<string, string | undefined>;
}): DecisionClient {
  const env = opts.env ?? process.env;
  const apiKey = opts.apiKey ?? env.MERCURY_API_KEY ?? env.FLUX_REVIEW_MERCURY_API_KEY;
  if (!apiKey) throw new Error("MERCURY_API_KEY is not set");
  const fetchImpl = opts.fetch ?? fetch;
  return {
    id: "mercury",
    async decide(input: DecideInput): Promise<DecideOutput> {
      const questions = systemOneQuestions(input);
      const { json } = clusterState(input);
      const payload = await postJson(fetchImpl, MERCURY_URL, apiKey, {
        model: MERCURY_MODEL,
        state: json,
        questions,
      });
      return decideNoulPayload("mercury", input, payload);
    },
  };
}

export function costUsd(clientId: DecisionClient["id"], usage: TokenUsage, responseCost?: number): number {
  if (responseCost != null && Number.isFinite(responseCost)) return responseCost;
  if (clientId === "jev") return usage.input_tokens * JEV_USD_PER_INPUT_TOKEN;
  if (clientId === "openai") return usage.input_tokens * OPENAI_LUNA_USD_PER_INPUT_TOKEN;
  if (clientId === "mercury") return usage.input_tokens * MERCURY_USD_PER_INPUT_TOKEN;
  return 0;
}

export { JEV_URL, MERCURY_URL, OPENAI_URL, TAG_THRESHOLD };
