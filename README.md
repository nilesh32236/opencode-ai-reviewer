# OpenCode AI Reviewer

AI-powered PR review, auto-fix, and codebase audit — as a GitHub Action and a GitHub App (Probot).

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/Language-TypeScript-blue.svg)](https://www.typescriptlang.org/)
[![PNPM](https://img.shields.io/badge/Package%20Manager-pnpm-orange.svg)](https://pnpm.io/)
[![Architecture Guide](https://img.shields.io/badge/Architecture-Agentic-purple.svg)](agent.md)
[![ADR](https://img.shields.io/badge/ADR-Architecture%20Decision%20Records-purple)](adr/)
[![Contributing](https://img.shields.io/badge/Contributing-CONTRIBUTING.md-brightgreen.svg)](CONTRIBUTING.md)
[![Changelog](https://img.shields.io/badge/Changelog-CHANGELOG.md-blue.svg)](CHANGELOG.md)

- **Review** PRs for bugs, security issues, and style problems.
- **Auto-fix** issues iteratively using compiler and test errors.
- **Audit** an entire codebase and file GitHub issues for findings.
- **Analyze** an issue and generate a step-by-step implementation plan before fixing.

Uses OpenCode models (`opencode/muse-spark-1.3-contributor-free`) by default; also supports OpenAI, Anthropic, and Gemini.

For details on the agent's internal architecture, execution loops, and prompt designs, refer to the [Architecture & Design Guide](agent.md).

---

## 🗺️ Project Roadmap

The project has an active development roadmap with clear milestones and strategic direction. For detailed information, see:

- **[ROADMAP.md](docs/ROADMAP.md)** - Comprehensive strategic roadmap with milestones, success metrics, and technical architecture evolution
- **[TIMELINE.md](docs/TIMELINE.md)** - Visual timeline, sprint planning, and detailed quarterly breakdown
- **[PROJECT-PLAN.md](docs/PROJECT-PLAN.md)** - Project plan summary with contribution opportunities and KPIs
- **[ROADMAP-SUMMARY.md](docs/ROADMAP-SUMMARY.md)** - One-page overview for stakeholders
- **[IMPROVEMENT-PLAN.md](IMPROVEMENT-PLAN.md)** - Detailed improvement phases currently being implemented

**Current Status**: v1.22.1 is the current stable release.  
**Next Major Release**: v2.0.0 is planned but NOT yet cut. Work toward it continues in `IMPROVEMENT-PLAN.md`; until a v2 tag exists, install from `v1.22.1` or a commit SHA rather than from a branch name.  
**Long-term Vision**: Enterprise-grade AI development platform (v3.0.0)

---

## Quick Start — GitHub Action

This project ships as a **composite GitHub Action** (`action.yml`). It does **not** ship
reusable workflows — no workflow in this repository declares `workflow_call`, so there is no
`review.yml` / `audit.yml` / `autofix.yml` / `setup.yml` to call from your own workflow. You copy
a workflow file into your repo, and that file calls the action with `uses:`.

### Option A: Copy a Ready-Made Workflow (Recommended)

Copy one of these into `.github/workflows/` of your repository and you are done — they already
include `actions/checkout`, permissions, concurrency guards and timeouts:

| Template | Use case |
|----------|----------|
| [examples/basic/review.yml](examples/basic/review.yml) | Single project — PR review (also responds to `/review`) |
| [examples/monorepo/review.yml](examples/monorepo/review.yml) | Monorepo — smaller batches, config file for project context |
| [examples/advanced/ai-suite.yml](examples/advanced/ai-suite.yml) | Review + autofix loop + scheduled audit + `/fix` on audit issues |

The smallest possible version of `examples/basic/review.yml` is:

```yaml
name: AI Code Review
on:
  pull_request:
    types: [opened, synchronize]

permissions:
  contents: read
  pull-requests: write
  issues: write

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 0

      - uses: nilesh32236/opencode-ai-reviewer@v1.22.1
        with:
          mode: review
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
```

> **Pinning a ref:** the examples above pin `v1.22.1`, the latest release. The floating `v1` tag
> is **currently stale** (it points at v1.5.4, far behind `main`) and should not be relied on —
> pin a released version tag instead.

> **Secrets configuration:** API keys are passed **only via GitHub Secrets**. Configure `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, and `GEMINI_API_KEY` in your repository's *Settings → Secrets and variables → Actions* if you use OpenAI, Anthropic, or Gemini models. The default OpenCode model (`opencode/muse-spark-1.3-contributor-free`) requires no external API key.
>
> **OpenCode gateway:** For `opencode-go/*` models (e.g. `opencode-go/muse-spark-1.3-contributor`), configure the **`OPENCODE_API_KEY` secret** and pass it as `opencode_api_key: ${{ secrets.OPENCODE_API_KEY }}`. The model itself is not a secret — read it from a repository **variable** so it can be changed without touching secrets: `model: ${{ vars.OPENCODE_MODEL || 'opencode-go/muse-spark-1.3-contributor' }}` (add `OPENCODE_MODEL` under *Settings → Secrets and variables → Actions → Variables*).

### Option B: Write the Workflow Yourself

Create `.github/workflows/pr-review.yml` for full control over every input:

```yaml
name: OpenCode PR Review
on:
  pull_request:
    types: [opened, synchronize]

jobs:
  review:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
      issues: write
    steps:
      - uses: actions/checkout@v6
      - uses: nilesh32236/opencode-ai-reviewer@v1.22.1
        with:
          mode: review
          github_token: ${{ secrets.GITHUB_TOKEN }}
          openai_api_key: ${{ secrets.OPENAI_API_KEY }}
          opencode_api_key: ${{ secrets.OPENCODE_API_KEY }}
          model: ${{ vars.OPENCODE_MODEL || 'opencode-go/muse-spark-1.3-contributor' }}
```

The Action runs `review` mode by default. Other modes: `fix`, `audit`, `analyze`, `post`, `self-heal`, `setup`, `docs`, `describe`, `changelog`.

### Setup Wizard (`setup` mode)

New to the reviewer? Run the setup validation before your first real review. It runs five pre-flight checks and posts a clear pass/fail report with actionable fixes:

1. **Secrets** — required tokens are present (`GITHUB_TOKEN` or a GitHub App `APP_ID` + private key, plus a provider API key when a non-`opencode/*` model is configured).
2. **Permissions** — the token/App can read the repository; `issues: write` / `pull-requests: write` scopes are assumed (not surfaced by the repo permissions endpoint for fine-grained tokens).
3. **OpenCode CLI** — installed and at version `>= 1.1.1`.
4. **Model connectivity** — a lightweight probe against the configured review model (or all configured models with `probe_all_models: true`).
5. **Config** — `.opencode-reviewer.yml` parses and referenced paths (audit prompts dir, target dirs, category files) exist.

Trigger it by running any workflow that invokes the Action with `mode: setup` (add a `workflow_dispatch` trigger to it), or comment `/setup` on any issue when the GitHub App is installed. The report is posted as an issue comment and to the job summary; the `setup_passed` output lets downstream steps gate on the result. See [docs/setup-flow.md](docs/setup-flow.md) for details.

### Docs Command (`/docs`) and `docs` mode

Comments `/docs` on a PR to add documentation comments (JSDoc/TSDoc, etc.) for the code changed in that PR. The docs agent:

1. Reads the PR diff and identifies changed functions, methods, classes, and exported types/consts.
2. Adds accurate doc comments (`@param`, `@returns`, exceptions, and a summary) for undocumented or incomplete changed code only.
3. Respects each file's existing documentation convention; only falls back to the configured style when a file has none.
4. **Never modifies existing, correct doc comments** or changes any code behavior.

It then opens a dedicated documentation PR from a `docs/issue-N` branch (the source PR's branch is left untouched), labeled `docs`. The docs branch is created from the source PR's **head**, so newly-added and modified files are documented as they exist on the PR — not the base branch.

- Force a style per invocation: `/docs --style=tsdoc`.
- In the Action, run `mode: docs` to push the generated docs directly onto the PR's head branch from CI. `mode: docs` pushes to the repo, so the workflow job needs `permissions: contents: write` (read-only `contents: read` is fine for modes that do not push).

```yaml
# .opencode-reviewer.yml
docs:
  enabled: true           # opt-in flag: gates the /docs command and `docs` mode (default: false)
  style: auto             # jsdoc | tsdoc | rest | doxygen | numpy | auto (infer per file, default)
```

`docs.enabled` gates the `/docs` command (App) and `docs` mode (Action); `docs.style` accepts `jsdoc`, `tsdoc`, `rest`, `doxygen`, `numpy`, or `auto` (default — the model infers each file's existing convention and falls back to JSDoc). An optional `docs_model` (Action input / `DOCS_MODEL` env / `docsModel` config) selects the model for documentation generation.

---

## Configuration Reference

| Input                    | Default                              | Description                                    |
| ------------------------ | ------------------------------------ | ---------------------------------------------- |
| `mode`                   | `review`                             | One of: `review`, `fix`, `audit`, `analyze`, `post`, `self-heal`, `setup`, `docs`, `describe`, `changelog` |
| `github_token`           | _(required)_                         | GitHub token for API access                    |
| `openai_api_key`         | —                                    | OpenAI API key — supply via `${{ secrets.OPENAI_API_KEY }}` |
| `anthropic_api_key`      | —                                    | Anthropic API key — supply via `${{ secrets.ANTHROPIC_API_KEY }}` |
| `gemini_api_key`         | —                                    | Google Gemini API key — supply via `${{ secrets.GEMINI_API_KEY }}` |
| `opencode_api_key`       | —                                    | OpenCode gateway key for `opencode-go/*` models — supply via `${{ secrets.OPENCODE_API_KEY }}` |
| `review_model`           | `opencode/muse-spark-1.3-contributor-free`    | Model for PR review                            |
| `fix_model`              | `opencode/muse-spark-1.3-contributor-free`    | Model for auto-fix                             |
| `audit_model`            | `opencode/muse-spark-1.3-contributor-free`    | Model for codebase audit                       |
| `docs_model`             | _(falls back to `review_model`)_     | Model for documentation generation (`docs` mode) |
| `doc_style`              | `auto`                               | Doc comment style for `docs` mode: `jsdoc`, `tsdoc`, `rest`, `doxygen`, `numpy`, or `auto` (infer per file, default) |
| `verification_model`     | _(falls back to `review_model`)_     | Model for meta-verification (false-positive filtering) |
| `enable_meta_verification` | `false`                            | Enable the meta-verification pass (also settable via `review.enableMetaVerification` in `.opencode-reviewer.yml`) |
| `mcp-servers` | `[]` | MCP server definitions (JSON array, only used when `enable_mcp: 'true'`). Each entry accepts `toolsCacheTtlMs` to bound how long its cached tool list is served; a global default is available via the `MCP_TOOLS_CACHE_TTL_MS` env var. Unset means the list is cached for the process lifetime. See [docs/mcp-tools-cache.md](docs/mcp-tools-cache.md). |
| `JEV_ENABLED` _(env var, not an action input)_ | `false` | Opt-in Jev validity pre-filter for the verification pass (set the `JEV_ENABLED` environment variable to `true`; model pin via `JEV_MODEL`, timeout via `JEV_TIMEOUT_MS`). When enabled, the MCP context ranker (Module 2) additionally re-ranks retrieved context by relevance, and the diff-risk gate (Module 3) scores the PR diff (stat + file list + description) to escalate high-risk PRs to full review. **Privacy:** enabling transmits finding summaries (file, line, message), MCP context excerpts, and PR diff summaries (stat, file list, description) (all truncated; secret-shaped text redacted in each case) to the external Jev endpoint (`https://opencode.ai/zen/v1/systemone`) — only enable when that sharing is acceptable. |
| `enable_test_gap_detection` | `false`                           | Opt-in test-gap analysis: flags code changes lacking corresponding test updates (also settable via `review.enableTestGapDetection` in `.opencode-reviewer.yml`) |
| `review_prompt_file`     | —                                    | Path to custom review prompt file              |
| `review_prompt_extra`    | —                                    | Extra context appended to the review prompt    |
| `enable_fix`             | `true`                               | Enable auto-fix mode                           |
| `max_fix_iterations`     | `3`                                  | Max review-fix cycles                          |
| `enable_audit`           | `false`                              | Enable codebase audit                          |
| `audit_target_dir`       | —                                    | Directory to audit                             |
| `max_files_per_batch`    | `3`                                  | Files per sub-agent batch                      |
| `max_lines_per_file`     | `500`                                | Max lines per file included in context         |
| `review_effort`          | _(unset = current behavior)_         | Effort preset trading depth for speed/cost: `lite` (2 files/batch, 200 lines/file, meta-verification off), `balanced` (current defaults), `max` (5 files/batch, 800 lines/file, meta-verification on), or `adaptive` (docs-only → `lite`, high-risk → `max`, otherwise `balanced`; deterministic, no extra model calls). Explicit `max_files_per_batch` / `max_lines_per_file` / `enable_meta_verification` always override the preset; invalid values warn and fall back to defaults |
| `review_preset`          | _(unset = config/default)_           | Review noise preset for sensitivity filtering: `default` (legacy behavior) or `chill` (suppress minor/style/low-confidence noise). Explicit input wins over `review.sensitivity.reviewPreset` from config; invalid values warn and fall back to defaults |
| `project_context`        | —                                    | Project description for review prompts         |
| `enable_mcp`             | `false`                              | Enable MCP servers for context enrichment. **Security:** local MCP servers are spawned from npm at runtime and receive only an allowlisted subset of the parent environment (credentials such as `GITHUB_TOKEN` are NOT forwarded unless you pass them explicitly via `environment`/`allowedEnv`) — only configure trusted servers via the `mcp-servers` input. |
| `include_strengths`      | `true`                               | Include positive feedback in output            |
| `review_comment_summary` | `true`                               | Post a summary comment on the PR               |
| `review_inline`          | `true`                               | Post findings as inline review comments on the PR diff (set to `false` for summary-only)
| `fail_on_severity`       | `off`                               | Opt-in CI gate: fail the action (exit code 1) when findings at or above this severity exist: `off`, `critical`, `important`, or `minor`. Defaults to `off` (never fails from findings) so existing installs are unaffected — set a threshold to opt in. See [Branch Protection](#branch-protection-required-status-check). |
| `run_checks_after_fix`   | —                                    | Commands to run after fix (e.g. `npm run lint`) |
> **Security:** Commands are validated against an allowlist (`fix.checkAllowlist` in `.opencode-reviewer.yml`, default `[pnpm, npm, yarn, node]`) to prevent shell injection. Add only trusted programs to the allowlist.
| `audit_prompt_file`      | —                                    | Path to custom audit prompt file               |
| `audit_prompt_name`      | —                                    | Audit category name to run (basename of a `.md` prompt in the audit prompts dir, e.g. `performance-efficiency`); omit for a random category |
| `audit_create_issues`    | `true`                               | Create GitHub issues for audit findings        |
| `audit_auto_fix`         | `false`                              | Auto-trigger fixes for audit findings          |
| `audit_labels`           | `audit`                              | Comma-separated labels for audit issues        |
| `probe_all_models`       | `false`                              | In setup mode, probe every configured model instead of only the review model |
| `enable_state_cache`     | `true`                               | Persist the learning database across runs using GitHub Actions Cache |
| `state_cache_key`        | `opencode-learning-state`            | Custom key prefix for the learning state cache |
| `git_user_name`          | `GITHUB_ACTOR`                       | Git user name for fix commits                  |
| `git_user_email`         | actor noreply email                  | Git user email for fix commits                 |

**Outputs:** `review_summary`, `verdict`, `critical_count`, `important_count`, `minor_count`, `changes_made`.

### Git Blame Awareness

By default (`include_pre_existing: false`), reviews fetch `git blame` for each diff hunk and tag lines as `[PR CHANGE]` or `pre-existing`, so the model prioritizes findings on lines introduced by the PR. This requires enough checkout history to resolve the PR's commit range (`git merge-base` / `git rev-list <base>..<head>`), so use `fetch-depth: 0` in the `actions/checkout@v6` step. When history is unavailable the review degrades gracefully (blame is skipped, full-diff review continues unchanged).

### Inline Review Mode

By default (`review_inline: true`), the reviewer posts findings as inline comments on the specific lines of the PR diff. Each inline comment includes:

- The issue severity label (`CRITICAL`, `IMPORTANT`, or `MINOR`)
- The issue message
- A suggestion (if provided), with a ````suggestion```` diff block for multi-line fixes

Findings that cannot be mapped to a diff line (e.g., global issues, file-level findings without a specific line) are included in the summary comment.

Set `review_inline: false` in your workflow inputs or `.opencode-reviewer.yml` (`review.inline: false`) to disable inline comments and post all findings as a single summary comment instead.

#### Config via `.opencode-reviewer.yml`

```yaml
review:
  inline: true    # or false for summary-only
  effort: lite    # lite | balanced | max | adaptive (default unset = current behavior)
  budget:
    enabled: false              # enable budget-based review adaptation (default: false — opt-in)
    summaryThreshold: 500       # PRs with >= this many diff lines use summary-only mode
    splitThreshold: 1000        # PRs with >= this many diff lines get a split recommendation
```

> **Opt-in by default:** Budget-based review is **disabled** by default (`enabled: false`) to preserve existing review behavior. Enable it explicitly (`enabled: true`) to opt in to adaptive review depth on large PRs.

When budget review is enabled and a PR exceeds the configured thresholds (based on the total added + deleted lines after exclude-pattern filtering), the reviewer adapts its depth:
- **< 500 lines** (default `summaryThreshold`): full detailed review.
- **>= 500 lines**: summary-only mode — critical patterns (security, breaking changes, API misuse) are still checked, but the review focuses on critical patterns and may report fewer findings. A budget-mode banner is added to the prompt.
- **>= 1000 lines** (default `splitThreshold`): critical patterns are checked, and a "Large PR Detected" banner recommending a split is prepended to the final review.

> **Note:** Budget modes focus the model's *output* on critical patterns; they do not reduce the embedded diff context, so input token consumption and runtime are essentially unchanged. For the largest PRs, consider splitting the PR or raising `maxLinesPerFile`/`batchSize` instead.

#### Review effort preset (`review.effort` / `review_effort`) — GitHub Action only

A single opt-in knob to trade review depth for speed and cost on small PRs versus risky ones.
Currently resolved in the GitHub Action entrypoint (`action/src/index.ts`) only; the Probot App
ignores `review.effort` (no preset effect there).

| Preset     | `batchSize` (files/batch) | `maxLinesPerFile` | `enableMetaVerification` |
| ---------- | ------------------------- | ----------------- | ------------------------ |
| _(unset)_  | current behavior          | current behavior  | configured value         |
| `lite`     | `2`                       | `200`             | `false`                  |
| `balanced` | current defaults (no overrides) | current defaults (no overrides) | configured value         |
| `max`      | `5`                       | `800`             | `true`                   |
| `adaptive` | per PR: docs-only → `lite`, high-risk → `max`, else `balanced` | same routing | same routing |

`lite` vs defaults: it reduces batch size 3 → 2. Its `maxLinesPerFile: 200` and
`enableMetaVerification: false` already match the lib defaults, so against lib defaults only
the batch size changes; against the Action input default (`max_lines_per_file: 500`) it also
constrains per-file context 500 → 200. `max` opts into deeper batches, 800-line context, and
meta-verification. `adaptive` adds no model calls: it reuses the deterministic docs-only check
and, when JEV is enabled, the existing diff-risk gate's high-risk level (fail-open to
`balanced` when the signal is unavailable).

Rules: explicit `max_files_per_batch` / `max_lines_per_file` / `enable_meta_verification` (action inputs) and config-file `review.enableMetaVerification` always override the preset; an unset or invalid value logs a warning and falls back to current defaults without failing the run. An explicitly-set-but-invalid `review_effort` input blocks the config-file fallback (fail-open to defaults).

#### Review noise preset (`review.sensitivity.reviewPreset` / `review_preset`)

`review_preset` exposes the existing sensitivity review preset directly as an Action input:
`default` preserves legacy filtering, while `chill` suppresses minor/style/low-confidence
noise and keeps important findings. An explicit `review_preset` input wins over
`review.sensitivity.reviewPreset` in the repo config; invalid input values warn and fall back
to defaults (an explicitly invalid input blocks config fallback, matching `review_effort`).

#### Per-path overrides

```yaml
overrides:
  - path: "packages/legacy/**"
    review:
      inline: false    # summary-only for legacy code
```

### Branch Protection (Required Status Check)

The reviewer can act as a CI quality gate. When findings meet or exceed the configured
severity threshold, the action exits with code `1` (and the GitHub App reports a failing
check run via the Checks API), so branch protection can block the merge.

The gate is **opt-in** — it defaults to `off` so existing installs are unaffected. Set the
threshold with the `fail_on_severity` input:

```yaml
- uses: nilesh32236/opencode-ai-reviewer@v1.22.1
  with:
    mode: review
    github_token: ${{ secrets.GITHUB_TOKEN }}
    fail_on_severity: critical   # off | critical | important | minor (default: off — opt-in)
```

- `critical`: fails only when critical findings exist.
- `important`: fails when important or critical findings exist.
- `minor`: fails when any finding exists.
- `off` (default): never fails from findings (preserves the legacy behavior).

> **Security:** when set as a workflow input, `fail_on_severity` is authoritative and takes
> precedence over the repository's `.opencode-reviewer.yml`, so a PR cannot disable its own
> gate by editing that file. When the input is omitted, the repo value applies.

The same knob is available per-repository via `.opencode-reviewer.yml` (used when the
workflow input is not set):

```yaml
review:
  failOnSeverity: important
```

For the GitHub App, set the `FAIL_ON_SEVERITY` environment variable (default `off`).
Unless set to `off`, the App always creates a check run named **OpenCode AI Reviewer** on the
PR head commit — `success` when the review is clean, `failure` when the threshold is
exceeded — so it can be used as a reliable required status check. Setting
`FAIL_ON_SEVERITY=off` disables check runs entirely.

> **Note:** the App's check runs require the `checks: write` permission. Existing App
> installs must approve this permission when upgrading (re-run `app.yml` / re-install).

**To enforce it in GitHub:**

1. Go to **Settings → Branches → Add branch protection rule** for the target branch (e.g. `main`).
2. Enable **Require status checks to pass before merging**.
3. In the status checks search box, select the check/job created by your workflow. For the
   GitHub Action, this is the workflow's job name; for the GitHub App, select the
   **OpenCode AI Reviewer** check run.
4. Optionally enable **Require branches to be up to date** and **Do not allow bypassing
   the above settings**.

> **Note:** check runs are only created for GitHub (`platform: github`). GitLab installs
> rely on the action's exit code for their CI gate instead.

### Meta-Verification Configuration

When `review.enableMetaVerification` is enabled, a second model pass re-checks the
reviewed findings and drops false positives. By default this pass uses the same model
as the review (`review_model`). To reduce the echo-chamber effect of a single model
confirming its own mistakes, set `verification_model` to a *different* model — ideally
a different provider family (e.g. Claude reviews + GPT verification, or vice versa) to
maximize ensemble diversity:

```yaml
# .opencode-reviewer.yml — enables the meta-verification pass
review:
  enableMetaVerification: true
```

```yaml
# workflow YAML — under `with:` on the action step
enable_meta_verification: "true"
verification_model: "openai/gpt-4o"
```

> **Note:** all model inputs (`review_model`, `fix_model`, `audit_model`, `verification_model`,
> etc.) must be in `provider/model-name` format (e.g. `openai/gpt-4o`, `anthropic/claude-sonnet-4`).
> Malformed values are rejected before the OpenCode CLI is started; unrecognized providers are
> passed through to the CLI, which is the authority on whether a provider/model is available.

> **Note:** the meta-verification *model* cannot be set from `.opencode-reviewer.yml` — the
> config file only toggles the pass (`review.enableMetaVerification`). Set the model via the
> `verification_model` action input (workflow YAML) or the `VERIFICATION_MODEL` environment
> variable (Probot app). The pass itself can be enabled from the config file
> (`review.enableMetaVerification: true`), the `enable_meta_verification` action input, or the
> `ENABLE_META_VERIFICATION` environment variable (Probot app). When the model is unset, the
> pass falls back to `review_model`. Each verification pass logs the agreement rate (issues
> kept / issues reviewed) so you can monitor how much the two models agree.

### Fix Configuration

Configure auto-fix behavior and verification commands:

```yaml
fix:
  maxIterations: 3
  runChecks:
    - "pnpm typecheck"
    - "pnpm lint"
  checkAllowlist:
    - pnpm
    - node
    - cargo
    - make
```

The `checkAllowlist` option controls which programs are allowed in `runChecks`. Commands using programs outside the allowlist are skipped with a warning. Default: `[pnpm, npm, yarn, node]`. This prevents shell injection from untrusted configuration sources — only add programs you trust.

Repo-file `linters[]` entries only execute when the operator opts in via `OPENCODE_ENABLE_REPO_LINTERS=1`, and with the gate on, tools without a config-discovery isolation flag (e.g. `rubocop`, `stylelint`) still load and execute checkout config.

### Conversation Configuration

Long-running `@mention` conversations — and `/ask` follow-up questions — are kept within the model's context window via a sliding window, summarization, and a hard turn limit:

```yaml
conversation:
  maxTurns: 50                 # auto-close after N assistant turns (0 = unlimited)
  slidingWindowSize: 20        # most-recent messages kept in full; older ones are summarized
  contextTokenBudget: 32000    # estimated-token budget for the conversation prompt (~75% of the model limit)
  summarizationModel: ~        # optional model override for summarization passes (defaults to conversation/review model)
  askCommandEnabled: true      # enable /ask follow-up questions (no @mention required)
  maxCodeReferences: 5         # max file:line references resolved into context per message
```

- **`maxTurns`** — once reached, the conversation is auto-closed with a clear message instead of growing unbounded.
- **`slidingWindowSize`** — messages older than this window are condensed into a summary snapshot rather than dropped.
- **`contextTokenBudget`** — the conversation prompt is trimmed (recent-window size reduced) to stay within this budget, logs estimated token usage against it, and warns when approaching it. Align it with the context window of your `conversationModel`/`reviewModel` (e.g. raise it for 128K-token models).
- **`summarizationModel`** — optional model used for the summarization passes that condense older messages; defaults to the conversation/review model.
- **`askCommandEnabled`** — when enabled, `/ask <question>` in a PR comment triggers a conversation even without an `@mention`. Set to `false` to keep `/ask` disabled.
- **`maxCodeReferences`** — maximum number of `file:line` references (e.g. `src/foo.ts:42`) resolved against the PR diff and injected into the prompt per message.

Conversation session state (turn count, sliding-window summary, auto-close flag) is persisted per thread in the learning store, so `@mention` and `/ask` threads survive app restarts and continue where they left off.

These values can also be set via environment variables (`CONVERSATION_MAX_TURNS`, `CONVERSATION_SLIDING_WINDOW_SIZE`, `CONVERSATION_CONTEXT_TOKEN_BUDGET`, `CONVERSATION_SUMMARIZATION_MODEL`) for the Probot app.

---

## MCP Server Configuration

The reviewer uses MCP (Model Context Protocol) servers for context enrichment. Both local (stdio) and remote (HTTP SSE) servers are supported.

### Action Input (`mcp-servers`)

When running as a GitHub Action, trusted servers can be configured directly via the `mcp-servers` input (used only when `enable_mcp: 'true'`) as a JSON array, e.g.:

```yaml
- uses: nilesh32236/opencode-ai-reviewer@v1.22.1
  with:
    enable_mcp: 'true'
    mcp-servers: |
      [
        { "name": "context7", "type": "local", "command": ["npx", "-y", "--quiet", "@upstash/context7-mcp"] },
        { "name": "my-remote-mcp", "type": "remote", "url": "https://mcp.example.com/sse", "environment": { "Authorization": "Bearer ${MCP_AUTH_TOKEN}" } }
      ]
```

Each entry is validated against the `MCPServerConfig` schema (`name`, `type` `"local"`/`"remote"`, `command[]`, `url`, `environment`, `timeoutMs`, `allowedTools[]`, `allowedEnv[]`). **SECURITY:** local MCP servers are spawned from npm at runtime. They receive only a built-in allowlisted subset of the parent environment (PATH, HOME, proxy/CI and platform vars — no credentials); any credential a server needs must be passed explicitly via `environment`, or via `allowedEnv[]` to forward specific parent env vars by name (keys are case-sensitive; an empty `allowedEnv` forwards no parent vars). Only configure trusted servers.

### Local Servers

```yaml
# .opencode-reviewer.yml
mcpServers:
  - name: context7
    type: local
    command: ['npx', '-y', '--quiet', '@upstash/context7-mcp']
    environment:
      CONTEXT7_API_KEY: ${CONTEXT7_API_KEY}
    timeoutMs: 5000    # optional, default 5000ms
```

### Remote Servers

```yaml
# .opencode-reviewer.yml
mcpServers:
  - name: my-remote-mcp
    type: remote
    url: https://mcp.example.com/sse
    environment:
      Authorization: Bearer ${MCP_AUTH_TOKEN}
      X-API-Key: ${MCP_API_KEY}
    timeoutMs: 10000   # optional, default 5000ms
```

Remote servers use SSE transport. Environment variables are passed as HTTP headers for authentication. See `lib/src/mcp/servers.ts` for pre-configured server definitions.

---

## State Persistence & Remote Database

### Learning State Cache (GitHub Actions)

When running as a GitHub Action, the learning database (`.opencode/learning.db`) lives on an ephemeral runner and is lost after each workflow run. To preserve learnings across runs, the action automatically saves and restores the `.opencode/` directory using the [GitHub Actions Cache](https://github.com/actions/cache).

- **Cache scope:** per-branch (keyed by `{state_cache_key}-{owner}/{repo}-{branch}`)
- **Fallback restore:** if no exact branch match exists, the most recently created cache entry across all branches in this repository will be used as a warm start
- **Disabled by:** setting `enable_state_cache: false` in your workflow inputs

### Remote Database (Distributed Environments)

For environments where caching is not viable — or when running across multiple runners — you can supply a persistent database connection string via the `DATABASE_URL` environment variable:

```yaml
- uses: nilesh32236/opencode-ai-reviewer@v1.22.1
  with:
    mode: review
    github_token: ${{ secrets.GITHUB_TOKEN }}
  env:
    DATABASE_URL: postgresql://user:password@host:5432/opencode_reviews
```

Supported database backends (in priority order):

| Scheme | Driver | Notes |
|--------|--------|-------|
| `postgres://` / `postgresql://` | `pg` | Full-featured SQL |
| `mysql://` | `mysql2` | Full-featured SQL |
| File path (e.g. `/data/learning.db`) | `better-sqlite3` | Default; uses cache for persistence |
| (no URL / missing driver) | JSON file fallback | Graceful degradation |

When `DATABASE_URL` is set, the learning store connects directly to the remote database, bypassing the file-based cache entirely. This is the recommended approach for production deployments that require durable learning across distributed workflows.

---

## GitHub App (Probot) — FROZEN

> **Status: frozen, no new development.** The Probot app in `app/` still
> builds and stays CI-green, but all new work targets the **GitHub Action**
> (`action/` + `lib/`). The Action is the supported integration; the App
> receives security fixes only. See the Action setup above.

The App listens for webhooks and works like the Action but runs as a hosted service.

### Setup

1. Create a GitHub App at **Settings > Developer settings > GitHub Apps**.
   Use the permissions from [`app/app.yml`](app/app.yml):
   - Pull requests: **write**
   - Issues: **write**
   - Contents: **write**
   - Metadata: **read**
2. Subscribe to events: `pull_request`, `pull_request_review_comment`, `issue_comment`, `issues`, `label`.

> **Least-privilege note.** A GitHub App installation token is scoped to the
> *maximum* permissions declared by the app and cannot be narrowed per webhook —
> `app/app.yml` therefore lists the overall maximum. Per-mode requirements are:
>
> | Mode | Contents | Issues | Pull requests |
> |------|----------|--------|---------------|
> | Review (`/review`) | read | write | write |
> | Audit (`/audit`) | read | write | write |
> | Analyze (`/analyze`) | read | write | write |
> | Autofix (`/fix`) | **write** | write | write |
> | Docs (`/docs`) | **write** | write | write |
>
> Only **autofix** (`FixSubscriber`) and **docs** (`DocsSubscriber`) exercise
> `contents: write`; the read-only modes operate with `contents: read`. If you
> never plan to use autofix or the `/docs` command you may grant the App
> `contents: read` instead. The same split applies when you drive the Action
> from your own workflow: give the job `contents: read` for review/audit jobs
> and `contents: write` for `mode: fix` and `mode: docs` jobs.

3. Generate a **private key** and note your **App ID**.
4. Configure environment variables (or a `.env` file):

```
APP_ID=<your-app-id>
PRIVATE_KEY_PATH=/path/to/pem
GITHUB_TOKEN=<token>
OPENAI_API_KEY=<key>
WEBHOOK_SECRET=<secret>
```

5. Run the app:

```bash
pnpm --filter @opencode-pr-agent/app build
pnpm --filter @opencode-pr-agent/app start
```

For local development with a tunnel, use [smee.io](https://smee.io):

```bash
npx smee --url https://smee.io/<your-channel> --path /api/webhook --port 3000
```

The app listens for these commands in PR/issue comments:
- `/review` or `/oc` — trigger a review
- `/fix` — trigger auto-fix
- `/audit` — trigger codebase audit
- `/analyze` — analyze an issue and generate an implementation plan
- `/docs` — generate documentation comments for code changed in a PR and open a documentation PR (style via `/docs --style=tsdoc`)

---

## Development

**Prerequisites:** Node.js >= 24.21.0 (Node 24 LTS "Krypton"; matches the shipped `node24` action runtime), pnpm >= 10.8.
Upgrade with `nvm install 24.21.0 && nvm use 24.21.0`. A below-floor runtime logs a warning (fail-open grace period); set `toolchain.enforceNodeFloor: true` to enforce. Note: `package.json` `engines` is an install-time gate (hard-fails only with `engine-strict` enabled, otherwise advisory), while the runtime floor check stays warn-only during the grace period. Phased plan: warn-only for one release, then harden toward fail-closed.

```bash
pnpm install                # install all workspace dependencies
pnpm build                  # build all packages (lib -> action, app)
pnpm test                   # run all tests
pnpm lint                   # run ESLint across packages
pnpm typecheck              # type-check all packages
pnpm setup:local            # start local Docker services (see docker/)
pnpm teardown:local         # stop local Docker services
```

### Project Structure

```
├── lib/                    # Shared library (types, engine, MCP client, prompt builder, GitHub helper)
│   └── src/
│       ├── config.ts       # Agent configuration & validation
│       ├── engine.ts       # Review/audit/fix engine
│       ├── opencode.ts     # OpenCode API client
│       ├── jsonl-parser.ts # JSONL parsing utilities
│       ├── mcp/            # MCP server integrations
│       ├── prompts/        # Built-in review/audit/fix prompts
│       ├── types/          # Shared TypeScript types
│       └── utils/          # Helpers (GitHub, file I/O, etc.)
├── action/                 # GitHub Action (consumes lib)
│   └── src/
│       ├── index.ts        # Action entry point
│       ├── inputs.ts       # Input parsing
│       ├── review.ts       # Review mode handler
│       ├── fix.ts          # Fix mode handler
│       ├── audit.ts        # Audit mode handler
│       └── post.ts         # Post-review handler
├── app/                    # Probot GitHub App (consumes lib)
│   └── src/
│       ├── index.ts        # App entry point & event handlers
│       └── handlers/       # Webhook route handlers
├── prompts/                # Custom prompt templates
├── docker/                 # Docker Compose for local dev
├── docs/                   # Additional documentation
├── examples/               # Example workflows
├── .agents/                # Customizations folder for AI agents
│   └── AGENTS.md           # Coding rules and commands for development agents
├── .opencode-reviewer.yml  # Dogfooding configuration file for reviews
├── .env.example            # Environment variables template
├── LICENSE                 # MIT License details
└── pnpm-workspace.yaml     # Workspace config (lib, action, app)
```

---

## Workspace Customization Rules (`AGENTS.md`)

If you are developing this codebase using an AI assistant (like Gemini or Antigravity), a dedicated workspace rule file is available under [`.agents/AGENTS.md`](.agents/AGENTS.md). This file guides the agent on monorepo package relationships, build instructions, linting commands, and verification processes.

## Architecture Decision Records

The reasoning behind the project's key architectural decisions is captured as Architecture Decision Records (ADRs) in the [`adr/`](adr/) directory. Each record explains the context, the decision, its consequences, and how to verify compliance. See the [ADR template](adr/ADR-TEMPLATE.md) before adding a new record.

---

## Contributing

Please see [CONTRIBUTING.md](CONTRIBUTING.md) for setup instructions, code conventions, and the PR process.

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for release history and version notes.

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

