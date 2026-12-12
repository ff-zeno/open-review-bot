# Providers and Agent Runners

`open-review-bot` separates **finder models** (direct HTTP API calls over redacted review packets) from **agent runners** (read-only tool-using agents for `verify`, `merge`, and `orchestrate`).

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

No stage has a fallback by default: when the configured model fails, the stage degrades (for example, merge keeps the finders' own grouping) instead of calling another provider. To add fallbacks, list models you have access to, and override `runner:` per stage or per fallback entry if needed:

```yaml
stages:
  verify:
    model: anthropic/claude-sonnet-5-5
    thinking: medium
    runner: claude-code
    fallbacks:
      - { model: xai/grok-4.6, thinking: high, runner: direct-api }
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
- **`direct-api`**: Calls any provider registered in `src/llm/models.ts` or overridden in `config/models.local.yml` / `config/models.yml` (including **xAI Grok**, **Anthropic**, **OpenAI**, **OpenRouter**, **Refuseless**) with a built-in read-only tool loop (`read_file`, `grep_files`, `glob_files`) strictly jailed to the review worktree.

## 2. Finder Providers & Models (`config/models.local.yml` / `config/models.yml`)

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
