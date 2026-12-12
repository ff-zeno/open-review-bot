# Providers and Agent Runners

Finders inspect redacted review packets. The verification, merge and final review agents can also read files in the checkout.

## 1. Agent Runners (`verify`, `merge`, `orchestrate`)

Configure the default runner in `config/open-review-bot.yml`:

```yaml
runner:
  default: claude-code   # claude-code | omp | codex | antigravity | direct-api
  claude_code:
    binary: claude
    use_api_key: false
  omp:
    binary: omp
    profile: open-review-bot
  codex:
    binary: codex
  antigravity:
    binary: agy
  direct_api:
    max_turns: 12
```

These three agent stages have no fallback by default. For example, if merge fails, the review keeps the finders' own grouping. To add fallbacks, list models you have access to and override `runner:` per stage or fallback entry:

```yaml
stages:
  verify:
    model: anthropic/claude-sonnet-5-5
    thinking: medium
    runner: claude-code
    fallbacks:
      - { model: openai/gpt-6.1-sol, thinking: medium, runner: codex }
  orchestrate:
    model: anthropic/claude-opus-5-5
    thinking: medium
    runner: claude-code
    fallbacks:
      - { model: google/gemini-3-pro, thinking: high, runner: antigravity }
```

### Runner details

- **`claude-code`** (default): Use a Claude Code version that supports [`--safe-mode`, `--strict-mcp-config`, and `--permission-mode dontAsk`](https://code.claude.com/docs/en/cli-reference). The runner allows only `Read`, `Grep`, and `Glob`. It disables skills and passes an empty MCP configuration instead of loading personal or repository servers. If your organization enforces a [managed MCP file](https://code.claude.com/docs/en/managed-mcp#exclusive-control-with-managed-mcp-json), Claude Code refuses to start with these flags. Use another runner rather than dropping the restrictions. The CLI still has no filesystem jail. It uses your Claude subscription by default. Set `runner.claude_code.use_api_key: true` to bill the API instead.
- **`omp`**: Runs `omp --profile <profile> -p --mode json --no-session --tools=read,grep,find,ast_grep,lsp` (profile defaults to `open-review-bot`). That profile is isolated and has its own auth, so set it up once: run `omp --profile open-review-bot` interactively, then sign in and configure providers there.
- **`codex`**: Runs `codex exec --json --ephemeral --sandbox read-only -C <cwd> -m <model>`.
- **`antigravity`**: Runs `agy --print --output-format stream-json --mode plan --sandbox --disable-slash-commands --model <model>`.
- **`direct-api`**: Calls a provider registered in `src/llm/models.ts` or configured in `config/models.local.yml` or `config/models.yml`. The read-only tool loop restricts file access to the review worktree.

## 2. Finder Providers & Models (`config/models.local.yml` / `config/models.yml`)

### Finder billing and cache reuse

The example starts every finder pass on the API. Haiku covers the extra lanes, limited to correctness and security on large reviews. Opus checks critical clusters in up to four packets. Compact reviews use only the main finders.

With `stages.finders.claude_code_on_credit_exhaustion: true`, an explicit insufficient-credit response from Anthropic lets Haiku 5.5 or Opus 5.5 retry once through your signed-in Claude Code CLI. The retry receives the same redacted packet without file tools. The next pass starts on the API again. Missing keys, rate limits and network errors do not trigger a switch. The bot cannot tell promotional credits from paid balance or prevent auto-recharge.

Set `stages.finders.claude_code_on_credit_exhaustion: false` to keep finders on the API. Older configs that omit the setting also stay on the API. For API-only operation, also set `runner.claude_code.use_api_key: true` for verification, merge and final review.

The first real finder request warms the cache for lanes with the same model, effort and packet. Anthropic marks the shared prefix for caching. Refuseless receives a shared cache key. There is no extra warm-up call. Cache hits depend on the provider and do not transfer from an API request to a Claude Code session.

Built-in model definitions live in `src/llm/models.ts`. To swap providers or add/override models without editing tracked files, copy `config/models.example.yml` to `config/models.local.yml` (or `config/models.yml`, both gitignored).

Every provider declares:
- `api`: `openai` (OpenAI-compatible `/chat/completions`) or `anthropic` (`/v1/messages`)
- `base_url`: Base URL of the provider API
- `key_env`: Name of the environment variable holding the API key (never the key itself)
- `models`: Map of model IDs to pricing (`input`, `cacheWrite5m`, `cacheRead`, `output` per 1M tokens), `context_window`, `max_output`, `efforts`, and optional `api_model` / `extra_body`

### Example: Switching DeepSeek / GLM to OpenRouter

In `config/models.local.yml`:

```yaml
providers:
  openrouter:
    api: openai
    base_url: https://openrouter.ai/api/v1
    key_env: OPENROUTER_API_KEY
    models:
      deepseek-v3:
        api_model: deepseek/deepseek-chat-v3-0324
        price: { input: 0.27, cacheWrite5m: 0, cacheRead: 0.07, output: 1.10 }
        context_window: 131072
        max_output: 64000
        efforts: [low, medium, high]
```

Then reference `openrouter/deepseek-v3` under `stages.finders.models` in `config/open-review-bot.yml`.
