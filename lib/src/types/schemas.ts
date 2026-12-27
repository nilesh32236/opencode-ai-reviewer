/**
 * Zod schemas for validating JSONL review output and configuration.
 * Provides runtime validation that TypeScript types alone cannot.
 */

import { z } from 'zod';
import { MODEL_STRING_REGEX } from '../utils/model-string.js';
import { MAX_TIMEOUT_MINUTES } from '../utils/timeout-policy.js';
import {
  DEFAULT_CHANGELOG_CATEGORIES,
  DEFAULT_SCA_LOCK_FILE_PATTERNS,
  DOC_STYLES,
  REVIEW_PRESETS,
  SEVERITY_GATES,
  VERDICT_MODES,
} from './index.js';

/** Error message shared by every model-field regex in AgentConfigSchema. */
const MODEL_STRING_ERROR = 'Must be "provider/model-name" format (e.g. "openai/gpt-4o")';

/** Zod schema validating severity levels. */
export const SeveritySchema = z.enum(['critical', 'important', 'minor']);

// ─── Review JSONL Entry Schemas ───────────────────────────
/** Zod schema validating a review summary entry. Requires text at least 10 characters. */
export const ReviewSummarySchema = z.object({
  type: z.literal('summary'),
  text: z.string().min(10, 'Summary text must be at least 10 characters'),
});

/** Zod schema validating a review verdict entry. Requires ready boolean and reasoning. */
export const ReviewVerdictSchema = z.object({
  type: z.literal('verdict'),
  ready: z.boolean(),
  reasoning: z.string().min(5, 'Verdict reasoning must be at least 5 characters'),
  autoFixable: z.boolean().optional().default(false),
  confidence: z.enum(['high', 'medium', 'low']).optional().default('low'),
});

/** Zod schema validating a review strength entry. Requires message at least 5 characters. */
export const ReviewStrengthSchema = z.object({
  type: z.literal('strength'),
  file: z.string().min(1).optional(),
  line: z.number().int().positive().optional(),
  message: z.string().min(5),
});

/** Zod schema validating a review issue finding. Requires non-empty file, positive line number, valid severity, and message. */
export const ReviewIssueSchema = z.object({
  type: z.literal('issue'),
  severity: SeveritySchema,
  file: z.string().min(1),
  line: z.number().int().positive(),
  message: z.string().min(5, 'Issue message must be at least 5 characters'),
  suggestion: z.string().optional(),
  suggestionCode: z.string().optional(),
  inline: z.boolean().optional().default(false),
  theoreticalRisk: z.boolean().optional(),
  entryPointPath: z.string().optional(),
  confidence: z.enum(['high', 'medium', 'low']).optional(),
  category: z.string().optional(),
});

/**
 * Zod schema validating a review executive summary entry.
 * Mirrors the manual parser's lenient handling (jsonl-parser.ts): a non-string
 * purpose/riskRationale falls back to '', an unknown riskLevel falls back to
 * 'low', and non-string breakingChanges entries are filtered out. This keeps
 * the schema and the manual/file parsers in agreement.
 */
export const ReviewExecutiveSummarySchema = z.object({
  type: z.literal('executive_summary'),
  purpose: z.preprocess((v) => (typeof v === 'string' ? v : ''), z.string()),
  riskLevel: z.preprocess(
    (v) => (typeof v === 'string' && ['low', 'medium', 'high'].includes(v) ? v : 'low'),
    z.enum(['low', 'medium', 'high']),
  ),
  riskRationale: z.preprocess((v) => (typeof v === 'string' ? v : ''), z.string()),
  breakingChanges: z.preprocess(
    (v) => (Array.isArray(v) ? v.filter((c: unknown) => typeof c === 'string') : []),
    z.array(z.string()),
  ),
});

/** Zod discriminated union for all review entry types. */
export const ReviewEntrySchema = z.discriminatedUnion('type', [
  ReviewSummarySchema,
  ReviewVerdictSchema,
  ReviewStrengthSchema,
  ReviewIssueSchema,
  ReviewExecutiveSummarySchema,
]);

// ─── Configuration Schema ─────────────────────────────────
/**
 * Zod schema validating MCP server configuration.
 * Shape-only by design (fail-open): `command` launchers and `url` hosts are
 * untrusted repo-file input, so allowlist/SSRF enforcement lives at the
 * connect sink (`mcp/client.ts` via `utils/safe-exec.ts`), never at parse
 * time where a rejection would discard unrelated review settings.
 */
export const MCPServerConfigSchema = z.object({
  name: z.string(),
  type: z.enum(['local', 'remote']),
  command: z.array(z.string()).optional(),
  url: z.string().url().optional(),
  environment: z.record(z.string()).optional(),
  timeoutMs: z.number().int().positive().optional(),
  /**
   * TTL (ms) for this server's cached tools-list. Omitted, zero, or invalid
   * means never-expire.
   *
   * Floored at 1000ms: a sub-second TTL is almost certainly a mistake, and
   * combined with an unreachable server it turns every call into a fresh
   * `listTools` retry ladder. The floor keeps that mistake bounded rather than
   * unbounded.
   */
  toolsCacheTtlMs: z.number().int().min(1000).optional(),
  allowedTools: z.array(z.string()).optional(),
  allowedEnv: z
    .array(z.string())
    .optional()
    .describe(
      'Allowlist of parent env var names forwarded to a local MCP subprocess. Keys are ' +
        'case-sensitive. Unset → built-in safe default; empty array → no parent vars ' +
        'forwarded; `environment` always overrides.',
    ),
  remoteTransport: z.enum(['auto', 'sse', 'streamable-http']).optional(),
  cwd: z.string().min(1).optional(),
  disabled: z.boolean().optional(),
});

/** Zod schema validating project context configuration. */
export const ProjectContextConfigSchema = z.object({
  description: z.string(),
  conventionsPath: z.string().optional(),
  typecheckCommands: z.array(z.string()).default([]),
  lintCommands: z.array(z.string()).default([]),
  customRules: z.string().optional(),
  autoLoadAgentsMd: z.boolean().default(false),
  autoLoadConventions: z.boolean().optional(),
  attributionFooter: z.boolean().optional(),
});

/** Zod schema validating token budget configuration. */
export const TokenBudgetConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    maxLinesComplex: z.number().int().min(50).max(5000).default(200),
    maxLinesSimple: z.number().int().min(5).max(100).default(20),
    complexityThreshold: z.number().min(0).max(100).default(30),
    simpleThreshold: z.number().min(0).max(100).default(10),
  })
  .refine((data) => data.simpleThreshold <= data.complexityThreshold, {
    message: 'simpleThreshold must be <= complexityThreshold',
    path: ['simpleThreshold'],
  });

/** Zod schema validating budget-based review configuration. */
export const ReviewBudgetConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    summaryThreshold: z.number().int().min(1).default(500),
    splitThreshold: z.number().int().min(1).default(1000),
  })
  .refine((data) => data.splitThreshold >= data.summaryThreshold, {
    message: 'splitThreshold must be >= summaryThreshold',
    path: ['splitThreshold'],
  });

/**
 * Zod schema validating token usage / cost tracking configuration.
 * Every field is optional and the whole object is wrapped in `.catch({})` so
 * a malformed costTracking block (string boolean, quoted rate, invalid
 * verbosity) falls back to an empty object instead of failing the whole config
 * parse and silently discarding unrelated settings. `enabled`/`verbosity` have
 * no schema-level defaults: when the config file omits them (or defines only
 * rates), they stay `undefined` so the action inputs — the primary opt-in
 * mechanism — are honored via the `??` fallback in the action wrapper.
 */
export const CostTrackingConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    verbosity: z.enum(['off', 'summary', 'detailed']).optional(),
    inputCostPer1K: z.number().nonnegative().optional(),
    outputCostPer1K: z.number().nonnegative().optional(),
  })
  .catch({});

/** Zod schema validating per-category sensitivity override. */
export const CategoryOverrideSchema = z.object({
  minSeverity: z.enum(['warning', 'error', 'critical']).optional(),
  enabled: z.boolean().optional(),
  // No 1..500 bounds here: out-of-range values are clamped by
  // `validateConfig()` (config.ts) instead of rejecting the whole config file.
  maxFindings: z.number().int().optional(),
});

/** Max characters per path-rule string (mirrors `sanitizePathRules` truncation). */
const MAX_PATH_RULE_STRING_LENGTH = 256;
/** Max globs per path rule (mirrors `sanitizePathRules` per-rule handling). */
const MAX_PATH_RULE_PATHS = 20;
/** Max reviewers/labels per path rule (mirrors `MAX_PATH_RULE_ENTRIES`). */
const MAX_PATH_RULE_LIST_ENTRIES = 20;
/** Max path rules kept (mirrors `MAX_PATH_RULES` in lib/src/config.ts). */
const MAX_PATH_RULES_ENTRIES = 20;

/** Non-empty trimmed string for path-rule globs, reviewers, and labels. */
const PathRuleStringSchema = z.string().trim().min(1).max(MAX_PATH_RULE_STRING_LENGTH);

/** Zod schema validating a single path-based routing rule. Accepts both the
 * canonical camelCase keys (`suggestReviewers`/`addLabels`) and the legacy
 * snake_case aliases (`suggest_reviewers`/`add_labels`); `sanitizePathRules`
 * (lib/src/config.ts) normalizes aliases to camelCase. String bounds mirror
 * the sanitizer caps so oversized repo config fails fast per-rule instead of
 * allocating unbounded arrays. A rule with no effective action is rejected
 * here (refine) and dropped individually by the fail-open array wrapper, so
 * one no-op rule never blocks its valid peers.
 * @since NEXT
 */
export const PathRuleSchema = z
  .object({
    paths: z.array(PathRuleStringSchema).min(1).max(MAX_PATH_RULE_PATHS),
    suggestReviewers: z.array(PathRuleStringSchema).max(MAX_PATH_RULE_LIST_ENTRIES).optional(),
    addLabels: z.array(PathRuleStringSchema).max(MAX_PATH_RULE_LIST_ENTRIES).optional(),
    suggest_reviewers: z.array(PathRuleStringSchema).max(MAX_PATH_RULE_LIST_ENTRIES).optional(),
    add_labels: z.array(PathRuleStringSchema).max(MAX_PATH_RULE_LIST_ENTRIES).optional(),
    skip: z.boolean().optional(),
  })
  .refine(
    (rule) =>
      (rule.suggestReviewers?.length ?? 0) > 0 ||
      (rule.suggest_reviewers?.length ?? 0) > 0 ||
      (rule.addLabels?.length ?? 0) > 0 ||
      (rule.add_labels?.length ?? 0) > 0 ||
      rule.skip === true,
    {
      message:
        'PathRule must define at least one effective action: suggestReviewers, addLabels, or skip: true',
    },
  );

/**
 * Fail-open wrapper for `review.pathRules`: drops invalid/no-op entries
 * individually (via `PathRuleSchema.safeParse`) and truncates extras instead
 * of failing the whole config parse, so one mistyped rule never discards
 * unrelated review settings. Non-array input degrades to `undefined` (review
 * all files). Final caps, glob validation, and alias normalization live in
 * `sanitizePathRules` (lib/src/config.ts).
 */
const PathRulesArraySchema = z.preprocess((value: unknown): unknown => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const kept: unknown[] = [];
  for (const entry of value) {
    if (kept.length >= MAX_PATH_RULES_ENTRIES) break;
    const parsed = PathRuleSchema.safeParse(entry);
    if (parsed.success) kept.push(parsed.data);
  }
  return kept;
}, z.array(PathRuleSchema).max(MAX_PATH_RULES_ENTRIES).optional());

/** Zod schema validating the opt-in `review.repoInstructions` auto-ingest block.
 * Fail-open: all fields optional, numerics clamped by `validateConfig()`
 * rather than failing the parse. Absent/false `enabled` preserves legacy output.
 * @since NEXT
 */
export const RepoInstructionsConfigSchema = z.object({
  enabled: z.boolean().optional().default(false),
  maxFiles: z.number().int().min(1).max(10).optional(),
  maxBytesPerFile: z
    .number()
    .int()
    .min(512)
    .max(32 * 1024)
    .optional(),
  maxTotalBytes: z
    .number()
    .int()
    .min(1024)
    .max(128 * 1024)
    .optional(),
});

/**
 * Zod schema validating the diff-scoping guard for review findings.
 * Fail-open: the field-level `.catch(undefined)` on the parent degrades a
 * malformed block to `undefined` (legacy path) instead of failing the parse.
 * @since NEXT
 */
export const FindingScopeConfigSchema = z.object({
  enforceDiffScope: z.boolean().optional(),
  requireLineQuote: z.boolean().optional(),
  blameDemotion: z.boolean().optional(),
});

/**
 * Zod schema validating per-repository sensitivity configuration.
 * Numeric caps intentionally omit `.min()/.max()` bounds — out-of-range values
 * are clamped by `validateConfig()` (config.ts) rather than failing the parse.
 * `maxTotalFindings` has no schema default so the cap is only active when a
 * repository explicitly configures it (the action/app defaults are neutral).
 */
export const ReviewSensitivitySchema = z.object({
  minSeverity: z.enum(['warning', 'error', 'critical']).default('warning'),
  confidenceThreshold: z.enum(['low', 'medium', 'high']).default('low'),
  maxFindingsPerCategory: z.number().int().optional(),
  maxTotalFindings: z.number().int().optional(),
  noiseBudget: z.number().int().optional(),
  focusAreas: z.array(z.string()).optional().default([]),
  ignorePatterns: z.array(z.string()).optional().default([]),
  findingScope: FindingScopeConfigSchema.optional().catch(undefined),
  // Fail-open by design: optional with no default so absent keys stay
  // undefined and legacy output is bit-identical; `.catch(undefined)` drops
  // invalid values to undefined (legacy path) instead of rejecting the whole
  // config file via `PromptConfigSchema.parse` (same pattern as `effort`).
  /** @since NEXT */
  severityGate: z.enum(SEVERITY_GATES).optional().catch(undefined),
  /** @since NEXT */
  reviewPreset: z.enum(REVIEW_PRESETS).optional().catch(undefined),
  /** @since NEXT */
  shellValidate: z.boolean().optional().catch(undefined),
  /** @since NEXT */
  shellCommands: z.array(z.array(z.string())).optional().catch(undefined),
});

/** Zod schema validating review configuration. */
export const ReviewConfigSchema = z.object({
  skipLabels: z.array(z.string()).default(['autofix', 'autofix:approved', 'autofix:merged']),
  skipActors: z.array(z.string()).default(['github-actions[bot]']),
  inline: z.boolean().default(true),
  enableReviewsArrayInline: z.boolean().optional().default(false),
  verdictMode: z.enum(VERDICT_MODES).optional().default('comment'),
  dedupFingerprints: z.boolean().optional().default(true),
  dedup_fingerprints: z.boolean().optional(),
  emitFixPayload: z.boolean().default(false),
  updateInPlace: z.boolean().optional().default(false),
  autoResolveAddressed: z.boolean().optional().default(true),
  emitChecksSummary: z.boolean().optional().default(false),
  previousFingerprintCommentIds: z.record(z.string(), z.number()).optional(),
  requireVerdict: z.boolean().default(true),
  commandTriggers: z.array(z.string()).default(['/oc', '/review']),
  excludePatterns: z
    .array(z.string())
    .default([
      '**/pnpm-lock.yaml',
      '**/package-lock.json',
      '**/yarn.lock',
      '**/*.min.js',
      '**/*.min.css',
      '**/*.generated.ts',
      '**/*.generated.js',
      '**/dist/**',
      '**/build/**',
      '**/.next/**',
      '**/coverage/**',
      '**/vendor/**',
      '**/action/lib/**',
      '**/*.bundle.js',
    ]),
  // Canonical camelCase key; the snake_case spelling is a deprecated alias
  // (see resolveExcludeAgentConfigs in lib/src/config.ts — camelCase wins when
  // both are set). Both are default-free here on purpose: a schema `.default()`
  // would be indistinguishable from an explicit value and break alias
  // precedence. The default (true) lives in DEFAULT_CONFIG and the engine's
  // fail-open `?? true` fallback.
  excludeAgentConfigs: z.boolean().optional(),
  exclude_agent_configs: z.boolean().optional(),
  enableReachability: z.boolean().optional().default(true),
  enableMetaVerification: z.boolean().optional().default(false),
  enableTestGapDetection: z.boolean().optional().default(false),
  showFunctionScores: z.boolean().optional().default(false),
  showBlastRadius: z.boolean().optional().default(false),
  showEffortEstimate: z.boolean().optional().default(true),
  showSelfReviewChecklist: z.boolean().optional().default(true),
  suppressLowConfidence: z.boolean().optional().default(false),
  enableCodebaseIndex: z.boolean().optional().default(true),
  includePreExisting: z.boolean().optional().default(false),
  tokenBudget: TokenBudgetConfigSchema.optional(),
  reviewBudget: ReviewBudgetConfigSchema.default(ReviewBudgetConfigSchema.parse({})),
  costTracking: CostTrackingConfigSchema.optional(),
  sensitivity: ReviewSensitivitySchema.optional(),
  categories: z.record(CategoryOverrideSchema).optional(),
  pathInstructions: z.record(z.string()).optional(),
  pathRules: PathRulesArraySchema,
  repoInstructions: RepoInstructionsConfigSchema.optional(),
  failOnSeverity: z.enum(['off', 'critical', 'important', 'minor']).default('off'),
  suggestTitleAndLabels: z.boolean().optional().default(false),
  applyRiskLabels: z.boolean().optional().default(false),
  applyReviewTimeLabels: z.boolean().optional().default(false),
  streamComments: z.boolean().optional().default(false),
  streamBatchSize: z.number().int().min(0).optional().default(0),
  effort: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
    z.enum(['lite', 'balanced', 'max', 'adaptive']).optional().catch(undefined),
  ),
  /** Per-setting explicit-override flags for adaptive effort routing. */
  effortExplicitOverrides: z
    .object({
      batchSize: z.boolean().optional(),
      maxLinesPerFile: z.boolean().optional(),
      enableMetaVerification: z.boolean().optional(),
    })
    .optional()
    .catch(undefined),
});

/** Zod schema validating audit configuration. */
export const AuditConfigSchema = z.object({
  promptsDir: z.string().default('.audit-prompts'),
  targetDirs: z.array(z.string()).default([]),
  autoFix: z.boolean().default(true),
  triggerLabel: z.string().default('autofix-trigger'),
  issueSeverityThreshold: SeveritySchema.default('minor'),
});

/** Zod schema validating the `/docs` documentation-generation configuration. */
export const DocsConfigSchema = z.object({
  enabled: z.boolean().default(false),
  style: z.enum(DOC_STYLES).default('auto'),
});

/** Zod schema validating the `/describe` PR-description configuration. */
export const DescribeConfigSchema = z.object({
  enabled: z.boolean().default(true),
  model: z.string().regex(MODEL_STRING_REGEX, MODEL_STRING_ERROR).optional(),
  useMarkers: z.boolean().default(false),
  publishAsComment: z.boolean().default(true),
  enableDiagram: z.boolean().default(false),
});

/** Zod schema validating the `/changelog` release-notes configuration. */
export const ChangelogConfigSchema = z.object({
  enabled: z.boolean().default(false),
  outputFormat: z.enum(['markdown', 'json']).default('markdown'),
  categories: z.record(z.string()).default(DEFAULT_CHANGELOG_CATEGORIES),
  filePath: z.string().default('CHANGELOG.md'),
  createPR: z.boolean().default(false),
  prBranchPrefix: z.string().default('changelog'),
  subdirectoryFilter: z.string().optional(),
  includeFiles: z.boolean().default(false),
  since: z.string().optional(),
});

/** Zod schema validating learning configuration with nested meta-review and pattern discovery defaults. */
export const LearningConfigSchema = z.object({
  enabled: z.boolean().default(true),
  feedbackSignals: z.array(z.string()).default(['dismissed', 'reaction', 'disputed_comment']),
  metaReview: z
    .object({
      enabled: z.boolean().default(true),
      interval: z.number().int().min(1).max(100).default(5),
      minFindingsForReview: z.number().int().min(1).default(3),
    })
    .default({}),
  patternDiscovery: z
    .object({
      enabled: z.boolean().default(true),
      minFrequency: z.number().int().min(1).default(3),
      windowSize: z.number().int().min(10).max(1000).default(100),
    })
    .default({}),
  suppressionRules: z
    .object({
      enabled: z.boolean().default(true),
      minDismissals: z.number().int().min(1).default(3),
      ttlDays: z.number().int().min(1).default(30),
      maxReviews: z.number().int().min(1).default(20),
      maxRules: z.number().int().min(1).default(25),
      excludeSeverities: z.array(z.string()).default(['critical']),
    })
    .default({}),
});

/**
 * Zod schema for linter configuration.
 * Shape-only by design (fail-open): `command` and `workingDirectory` are
 * untrusted repo-file input, so the basename allowlist and checkout
 * confinement are enforced in `validateConfig()` (config.ts) and
 * defensively at the exec sink (`engine.ts` via `utils/safe-exec.ts`).
 */
export const LinterConfigSchema = z.object({
  pattern: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  workingDirectory: z.string().optional(),
  parseFormat: z.enum(['eslint', 'ruff', 'generic']).optional().default('generic'),
  timeout: z.number().int().positive().optional(),
});

/**
 * Zod schema validating a single custom LLM provider entry.
 * All fields are optional strings; validity of URLs/keys is enforced when the
 * provider map is built for the OpenCode CLI, never at config-parse time, so a
 * placeholder or env-injected value can never fail the whole config parse.
 */
export const LLMProviderConfigSchema = z.object({
  type: z.enum(['openai-compatible', 'azure', 'bedrock', 'ollama']),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  endpoint: z.string().optional(),
  resourceName: z.string().optional(),
  apiVersion: z.string().optional(),
  deployment: z.string().optional(),
  modelId: z.string().optional(),
  region: z.string().optional(),
  model: z.string().optional(),
  models: z.array(z.string()).optional(),
  // Fractional milliseconds are accepted and rounded to the nearest int
  // downstream (e.g. 1500.5 -> 1501). Field-level .catch(undefined) keeps a
  // single invalid timeout from failing the whole provider entry so
  // validateConfig() can warn per-field and preserve baseUrl/type.
  headerTimeoutMs: z.number().finite().positive().optional().catch(undefined),
  chunkTimeoutMs: z.number().finite().positive().optional().catch(undefined),
});

/**
 * Zod schema validating the custom LLM provider configuration section.
 * Custom LLM hosting is a non-critical, opt-in enterprise feature, so a fully
 * malformed `llm:` block falls back to an empty provider map (mirroring
 * `NotificationsConfigSchema`) instead of failing the whole config parse.
 *
 * Provider entries are validated with {@link LLMProviderConfigSchema}; a single
 * invalid provider (e.g. an unsupported `type` or a mistyped field) neutralizes
 * only that entry (falling back to `{}`) while valid peers and `defaultProvider`
 * survive. Dropping invalid providers is the single responsibility of
 * `validateConfig()` in config.ts, which warns when it drops one.
 */
/** Inferred output type of {@link LLMProviderConfigSchema}. */
type LLMProviderConfigSchemaOutput = z.infer<typeof LLMProviderConfigSchema>;
/** Per-entry fallback for a provider that fails {@link LLMProviderConfigSchema}. */
const LLMProviderFallback = {} as LLMProviderConfigSchemaOutput;

export const LLMConfigSchema = z
  .object({
    defaultProvider: z.string().optional(),
    providers: z
      .record(z.string(), LLMProviderConfigSchema.catch(LLMProviderFallback))
      .optional()
      .default({}),
  })
  .catch(({ input }) => ({
    defaultProvider: (input as { defaultProvider?: string } | undefined)?.defaultProvider,
    providers: {},
  }));

/** Zod schema validating rate limiting configuration. */
export const RateLimitingConfigSchema = z.object({
  enabled: z.boolean().default(true),
  reviewsPerRepoPerHour: z.number().int().min(0).max(1000).default(10),
  reviewsPerUserPerDay: z.number().int().min(0).max(10000).default(50),
  prCooldownMinutes: z.number().int().min(0).max(1440).default(2),
  conversationCooldownSeconds: z.number().int().min(0).max(3600).default(30),
  dailyTokenBudget: z.number().int().min(0).default(500000),
  estimatedTokensPerCommand: z.number().int().min(0).default(25000),
  estimatedTokensPerInteractive: z.number().int().min(0).default(5000),
  adminUsers: z.array(z.string()).default([]),
  retentionHours: z.number().int().min(1).max(8760).default(48),
  failClosedOnReservationError: z.boolean().default(true),
});

/**
 * Zod schema validating structured event logging configuration.
 * `path` drives runner filesystem writes and is untrusted repo-file input:
 * checkout confinement is enforced in `validateConfig()` (config.ts) and at
 * registration (`event-bus/register-event-subscribers.ts`).
 */
export const EventLoggingConfigSchema = z.object({
  enabled: z.boolean().default(false),
  path: z.string().default('.opencode/events.ndjson'),
});

/**
 * Zod schema validating deterministic hardcoded secret / credential scanning
 * configuration. All fields are optional with safe defaults; a malformed
 * `secrets:` block falls back to defaults (mirroring `CostTrackingConfigSchema`)
 * so a broken section never fails the whole config parse.
 */
export const SecretsConfigSchema = z
  .object({
    enabled: z.boolean().optional().default(true),
    entropyThreshold: z.number().min(0).max(8).optional().default(4.5),
    minLength: z.number().int().min(1).max(1024).optional().default(32),
    allowlist: z.array(z.string()).optional().default([]),
    failCI: z.boolean().optional().default(false),
    excludePatterns: z.array(z.string()).optional().default([]),
  })
  .catch({
    enabled: true,
    entropyThreshold: 4.5,
    minLength: 32,
    allowlist: [],
    failCI: false,
    excludePatterns: [],
  });

/**
 * Zod schema validating deterministic Software Composition Analysis (SCA)
 * configuration. All fields are optional with safe defaults; a malformed
 * `sca:` block falls back to defaults (mirroring `SecretsConfigSchema`) so a
 * broken section never fails the whole config parse.
 */
export const SCAConfigSchema = z
  .object({
    enabled: z.boolean().optional().default(true),
    minSeverity: SeveritySchema.optional().default('important'),
    lockFilePatterns: z.array(z.string()).optional().default(DEFAULT_SCA_LOCK_FILE_PATTERNS),
    excludePatterns: z.array(z.string()).optional().default([]),
  })
  .catch({
    enabled: true,
    minSeverity: 'important',
    lockFilePatterns: DEFAULT_SCA_LOCK_FILE_PATTERNS,
    excludePatterns: [],
  });

/**
 * Zod schema validating toolchain / runtime floor configuration.
 * Additive and fail-open: a malformed `toolchain:` block falls back to
 * warn-only defaults so a broken section never fails the whole config parse.
 * @since NEXT
 */
export const ToolchainConfigSchema = z
  .object({
    enforceNodeFloor: z.boolean().default(false),
  })
  .catch({
    enforceNodeFloor: false,
  });

/**
 * Zod schema validating the autofix safety-ceiling configuration.
 * Additive and fail-open: a malformed `autofixSafety:` block falls back to
 * deny-destructive + require-approval defaults so a broken section never
 * fails the whole config parse.
 * @since NEXT
 */
export const AutofixSafetyConfigSchema = z
  .object({
    destructiveAllowlist: z.array(z.string()).default([]),
    requireManualApproval: z.boolean().default(true),
  })
  .catch({ destructiveAllowlist: [], requireManualApproval: true });

/**
 * Zod schema validating a pluggable event subscriber configuration entry.
 * `path` is loaded via dynamic `import()` (arbitrary checkout code execution)
 * and is untrusted repo-file input: loading is default-denied unless the
 * operator opts in via `OPENCODE_ENABLE_EVENT_SUBSCRIBERS=1` (see
 * `event-bus/register-event-subscribers.ts`).
 */
export const PluggableSubscriberConfigSchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
});

/**
 * Zod schema validating a single specialized agent's configuration.
 * Per-agent model fields are intentionally stringly-typed (no provider/model
 * regex) so a custom model id can never fail the whole config parse; model
 * validity is enforced at dispatch time by the OpenCode CLI.
 */
export const MultiAgentAgentConfigSchema = z.object({
  enabled: z.boolean().default(true),
  model: z.string().optional(),
  promptFile: z.string().optional(),
});

/** Known specialized-agent category keys accepted in the multiAgent.agents record. */
const AGENT_CATEGORY_KEYS = ['security', 'performance', 'quality', 'logic'] as const;

/**
 * Zod schema validating the multi-agent review architecture configuration.
 * Multi-agent mode is enabled by default: a single `opencode run` process
 * dispatches read-only review subagents (security, performance, quality,
 * logic) via the task tool, replacing the legacy N-process batch path for
 * multi-batch PRs. Set `enabled: false` to revert to the legacy path
 * everywhere. The `agents` record is keyed leniently (any string) and
 * filtered to known categories in a transform so a single mistyped
 * agent-category key (e.g. `secuirty:`) drops only the offending block
 * instead of failing the whole parse — mirroring `validateConfig`'s skip
 * behavior. The outer `.catch(...)` (mirroring `NotificationsConfigSchema`)
 * still guards a fully malformed `multiAgent:` section so unrelated review
 * settings are never silently discarded.
 */
export const MultiAgentConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    agents: z
      .record(z.string(), z.unknown())
      .transform((agents: Record<string, unknown>) => {
        const filtered: Record<string, z.infer<typeof MultiAgentAgentConfigSchema>> = {};
        for (const [key, value] of Object.entries(agents)) {
          if (!(AGENT_CATEGORY_KEYS as readonly string[]).includes(key)) continue;
          const parsed = MultiAgentAgentConfigSchema.safeParse(value);
          if (parsed.success) {
            filtered[key] = parsed.data;
          }
        }
        return filtered;
      })
      .default({}),
    synthesis: z
      .object({
        enabled: z.boolean().default(true),
        model: z.string().optional(),
      })
      .default({ enabled: true }),
  })
  .catch({ enabled: true, agents: {}, synthesis: { enabled: true } });

/**
 * Zod schema validating Slack incoming-webhook notification configuration.
 * Webhook URLs are intentionally lenient (plain strings) so a placeholder or
 * env-injected value in `.opencode-reviewer.yml` can never fail the whole
 * config parse; URL validity is enforced at dispatch time by the notifier.
 */
export const SlackConfigSchema = z.object({
  webhookUrl: z.string().optional(),
  channel: z.string().optional(),
});

/** Zod schema validating Microsoft Teams webhook notification configuration. */
export const TeamsConfigSchema = z.object({
  webhookUrl: z.string().optional(),
});

/**
 * Zod schema validating webhook notification configuration.
 * Notifications are an opt-in, non-critical side channel, so the whole block is
 * wrapped in `.catch({})` (mirroring `CostTrackingConfigSchema`): a malformed
 * `notifications:` section must degrade to the defaults instead of failing the
 * entire config parse and silently discarding unrelated review settings.
 */
export const NotificationsConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    minSeverity: SeveritySchema.default('critical'),
    slack: SlackConfigSchema.optional(),
    teams: TeamsConfigSchema.optional(),
  })
  .catch({ enabled: false, minSeverity: 'critical' });

/** Zod schema validating the full agent configuration, merging provided values with defaults. */
export const AgentConfigSchema = z.object({
  platform: z.enum(['github', 'gitlab']).optional().default('github'),
  reviewModel: z
    .string()
    .regex(MODEL_STRING_REGEX, MODEL_STRING_ERROR)
    .default('opencode/muse-spark-1.3-contributor-free'),
  fixModel: z
    .string()
    .regex(MODEL_STRING_REGEX, MODEL_STRING_ERROR)
    .default('opencode/muse-spark-1.3-contributor-free'),
  auditModel: z.string().regex(MODEL_STRING_REGEX, MODEL_STRING_ERROR).optional(),
  docsModel: z.string().regex(MODEL_STRING_REGEX, MODEL_STRING_ERROR).optional(),
  synthesisModel: z.string().regex(MODEL_STRING_REGEX, MODEL_STRING_ERROR).optional(),
  verificationModel: z.string().regex(MODEL_STRING_REGEX, MODEL_STRING_ERROR).optional(),
  metaReviewModel: z.string().regex(MODEL_STRING_REGEX, MODEL_STRING_ERROR).optional(),
  explanationModel: z.string().regex(MODEL_STRING_REGEX, MODEL_STRING_ERROR).optional(),
  conversationModel: z.string().regex(MODEL_STRING_REGEX, MODEL_STRING_ERROR).optional(),
  analysisModel: z.string().regex(MODEL_STRING_REGEX, MODEL_STRING_ERROR).optional(),
  describeModel: z.string().regex(MODEL_STRING_REGEX, MODEL_STRING_ERROR).optional(),
  batchSize: z.number().int().min(1).max(10).default(3),
  maxLinesPerFile: z.number().int().min(0).max(5000).default(200),
  maxIterations: z.number().int().min(1).max(10).default(3),
  // Optional hard application deadline; omission is the normal no-timeout mode.
  timeoutMinutes: z.number().int().min(1).max(MAX_TIMEOUT_MINUTES).optional(),
  enableMCP: z.boolean().default(false),
  mcpServers: z.array(MCPServerConfigSchema).default([]),
  projectContext: ProjectContextConfigSchema.default({
    description: '',
    typecheckCommands: [],
    lintCommands: [],
  }),
  review: ReviewConfigSchema.default({}),
  audit: AuditConfigSchema.default({}),
  docs: DocsConfigSchema.default({}),
  describe: DescribeConfigSchema.default({}),
  changelog: ChangelogConfigSchema.default({}),
  learning: LearningConfigSchema.default({}),
  linters: z.array(LinterConfigSchema).default([]),
  rateLimiting: RateLimitingConfigSchema.default(RateLimitingConfigSchema.parse({})),
  eventLogging: EventLoggingConfigSchema.default(EventLoggingConfigSchema.parse({})),
  eventSubscribers: z.array(PluggableSubscriberConfigSchema).default([]),
  notifications: NotificationsConfigSchema.default(NotificationsConfigSchema.parse({})),
  multiAgent: MultiAgentConfigSchema.default(MultiAgentConfigSchema.parse({})),
  secrets: SecretsConfigSchema.default(SecretsConfigSchema.parse({})),
  sca: SCAConfigSchema.default(SCAConfigSchema.parse({})),
  toolchain: ToolchainConfigSchema.default(ToolchainConfigSchema.parse({})),
  autofixSafety: AutofixSafetyConfigSchema.default(AutofixSafetyConfigSchema.parse({})),
  llm: LLMConfigSchema.optional(),
});

// ─── Prompt Config Schema (YAML config file) ──────────────
/** Zod schema validating per-path/per-branch config overrides in the prompt config file. */
export const ConfigOverrideSchema = z.object({
  path: z.string().optional(),
  branch: z.string().optional(),
  review: z
    .object({
      customRules: z.array(z.string()).optional(),
      inline: z.boolean().optional(),
    })
    .optional(),
  fix: z
    .object({
      maxIterations: z.number().int().min(1).max(10).optional(),
    })
    .optional(),
  audit: z
    .object({
      categories: z.array(z.string()).optional(),
    })
    .optional(),
});

/** Zod schema validating the full prompt configuration from a YAML/JSON config file. All sections are optional and will be merged with defaults. */
export const PromptConfigSchema = z.object({
  platform: z.enum(['github', 'gitlab']).optional(),
  review: z
    .object({
      skipLabels: z.array(z.string()).optional(),
      skipActors: z.array(z.string()).optional(),
      systemPrompt: z.string().optional(),
      extraContext: z.string().optional(),
      customRules: z.array(z.string()).optional(),
      inline: z.boolean().optional(),
      suppressLowConfidence: z.boolean().optional(),
      excludePatterns: z.array(z.string()).optional(),
      excludeAgentConfigs: z.boolean().optional(),
      exclude_agent_configs: z.boolean().optional(),
      tokenBudget: TokenBudgetConfigSchema.optional(),
      enableReachability: z.boolean().optional(),
      enableMetaVerification: z.boolean().optional(),
      enableTestGapDetection: z.boolean().optional(),
      showFunctionScores: z.boolean().optional(),
      showBlastRadius: z.boolean().optional(),
      showEffortEstimate: z.boolean().optional(),
      showSelfReviewChecklist: z.boolean().optional(),
      enableReviewsArrayInline: z.boolean().optional(),
      verdictMode: z.enum(VERDICT_MODES).optional(),
      emitFixPayload: z.boolean().optional(),
      updateInPlace: z.boolean().optional(),
      emitChecksSummary: z.boolean().optional(),
      enableCodebaseIndex: z.boolean().optional(),
      includePreExisting: z.boolean().optional(),
      budget: z
        .object({
          enabled: z.boolean().optional(),
          summaryThreshold: z.number().int().min(1).optional(),
          splitThreshold: z.number().int().min(1).optional(),
        })
        .optional(),
      costTracking: CostTrackingConfigSchema.optional(),
      sensitivity: ReviewSensitivitySchema.optional(),
      categories: z.record(CategoryOverrideSchema).optional(),
      // Permissive by design (fail-open): entry caps (10 entries / 2 KB each) and
      // glob validation live in sanitizePathInstructions (lib/src/config.ts) and
      // getMatchedPathInstructions (lib/src/prompts/builder.ts).
      pathInstructions: z.record(z.string()).optional(),
      // Fail-open by design: invalid/no-op entries are dropped individually
      // and extras truncated by PathRulesArraySchema; caps, glob validation,
      // and alias normalization live in sanitizePathRules (lib/src/config.ts)
      // and matchPathRules (lib/src/review/path-rules.ts).
      pathRules: PathRulesArraySchema,
      repoInstructions: RepoInstructionsConfigSchema.optional(),
      failOnSeverity: z.enum(['off', 'critical', 'important', 'minor']).optional(),
      suggestTitleAndLabels: z.boolean().optional(),
      applyRiskLabels: z.boolean().optional(),
      applyReviewTimeLabels: z.boolean().optional(),
      streamComments: z.boolean().optional(),
      streamBatchSize: z.number().int().min(0).optional(),
      effort: z.preprocess(
        (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
        z.enum(['lite', 'balanced', 'max', 'adaptive']).optional().catch(undefined),
      ),
    })
    .optional(),
  fix: z
    .object({
      systemPrompt: z.string().optional(),
      maxIterations: z.number().int().min(1).max(10).optional(),
      runChecks: z.array(z.string()).optional(),
      checkAllowlist: z.array(z.string()).optional(),
    })
    .optional(),
  audit: z
    .object({
      promptsDir: z.string().optional(),
      categories: z.array(z.string()).optional(),
      targetDirs: z.array(z.string()).optional(),
      createIssues: z.boolean().optional(),
      autoFix: z.boolean().optional(),
    })
    .optional(),
  docs: DocsConfigSchema.optional(),
  describe: DescribeConfigSchema.optional(),
  changelog: ChangelogConfigSchema.optional(),
  learning: z
    .object({
      enabled: z.boolean().optional(),
      feedbackSignals: z.array(z.string()).optional(),
      metaReview: z
        .object({
          enabled: z.boolean().optional(),
          interval: z.number().int().min(1).optional(),
          minFindingsForReview: z.number().int().min(0).optional(),
        })
        .optional(),
      patternDiscovery: z
        .object({
          enabled: z.boolean().optional(),
          minFrequency: z.number().int().min(1).optional(),
          windowSize: z.number().int().min(1).optional(),
        })
        .optional(),
      suppressionRules: z
        .object({
          enabled: z.boolean().optional(),
          minDismissals: z.number().int().min(1).optional(),
          ttlDays: z.number().int().min(1).optional(),
          maxReviews: z.number().int().min(1).optional(),
          maxRules: z.number().int().min(1).optional(),
          excludeSeverities: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .optional(),
  project: z
    .object({
      name: z.string().optional(),
      description: z.string().optional(),
      conventions: z.array(z.string()).optional(),
      commandReference: z.record(z.string()).optional(),
      autoLoadAgentsMd: z.boolean().optional(),
      autoLoadConventions: z.boolean().optional(),
      attributionFooter: z.boolean().optional(),
    })
    .optional(),
  conversation: z
    .object({
      maxTurns: z.number().int().min(0).max(1000).optional(),
      slidingWindowSize: z.number().int().min(1).max(500).optional(),
      contextTokenBudget: z.number().int().min(1000).max(1000000).optional(),
      summarizationModel: z.string().optional(),
      askCommandEnabled: z.boolean().optional(),
      maxCodeReferences: z.number().int().min(1).max(20).optional(),
    })
    .optional(),
  overrides: z.array(ConfigOverrideSchema).optional(),
  linters: z.array(LinterConfigSchema).optional(),
  eventLogging: EventLoggingConfigSchema.optional(),
  eventSubscribers: z.array(PluggableSubscriberConfigSchema).optional(),
  notifications: NotificationsConfigSchema.optional(),
  multiAgent: MultiAgentConfigSchema.optional(),
  secrets: SecretsConfigSchema.optional(),
  sca: SCAConfigSchema.optional(),
  toolchain: ToolchainConfigSchema.optional(),
  autofixSafety: AutofixSafetyConfigSchema.optional(),
  llm: LLMConfigSchema.optional(),
});
