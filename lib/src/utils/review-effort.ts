import type { ReviewEffort } from '../types/index.js';

/** Concrete settings contributed by a review effort preset. */
export interface ReviewEffortPreset {
  /** Maximum files per sub-agent batch. */
  batchSize: number;
  /** Maximum lines per file included in context. */
  maxLinesPerFile: number;
  /** Whether the meta-verification pass runs. */
  enableMetaVerification: boolean;
}

/** Deterministic signals used to route the `adaptive` effort preset. */
export interface AdaptiveReviewEffortSignals {
  /** True when every changed path is documentation-only. */
  docsOnly?: boolean;
  /** True when the diff-risk gate reports a high-risk PR. */
  highRisk?: boolean;
}

/** Concrete effort routed for a single review by `adaptive`. */
export type AdaptiveReviewEffort = 'lite' | 'balanced' | 'max';

/**
 * Preset mapping for `review.effort` / `review_effort`.
 *
 * `balanced` is intentionally absent: it resolves to null (identity — keep
 * current defaults) so it never overrides explicit values. `adaptive` is also
 * absent from the static map because the engine routes it per PR from
 * deterministic diff signals.
 *
 * `lite` effect vs defaults: it reduces batchSize 3 → 2. Its
 * `maxLinesPerFile: 200` and `enableMetaVerification: false` already match the
 * lib defaults (`DEFAULT_CONFIG`: 200 / false), so against lib defaults only
 * the batch size changes; against the Action input defaults
 * (`max_files_per_batch: 3`, `max_lines_per_file: 500`) it also constrains
 * per-file context 500 → 200.
 *
 * `max` is the conservative opposite: larger batches (5), deeper per-file
 * context (800 lines), and the meta-verification pass enabled. It is opt-in
 * only and explicit per-setting inputs always win.
 */
export const REVIEW_EFFORT_PRESETS: Record<'lite' | 'max', ReviewEffortPreset> = {
  lite: { batchSize: 2, maxLinesPerFile: 200, enableMetaVerification: false },
  max: { batchSize: 5, maxLinesPerFile: 800, enableMetaVerification: true },
};

/**
 * Normalize a raw effort value (action input or config file) to a known preset.
 * Unknown or unset values return null so callers fall back to current defaults.
 * @param input - Raw effort value (already trimmed/lowercased by callers or not).
 * @returns The preset name, or null when unset/unknown.
 */
export function parseReviewEffort(input: unknown): ReviewEffort | null {
  if (typeof input !== 'string') return null;
  const normalized = input.trim().toLowerCase();
  if (
    normalized === 'lite' ||
    normalized === 'balanced' ||
    normalized === 'max' ||
    normalized === 'adaptive'
  ) {
    return normalized;
  }
  return null;
}

/**
 * Resolve an effort preset to its concrete settings.
 * `balanced` and `adaptive` resolve to null (identity — keep current defaults
 * or let the engine route adaptively) so they never override explicit values;
 * `lite` and `max` return copies of their preset values.
 * @param effort - Parsed effort preset, or null/undefined when unset.
 * @returns Preset settings for `lite`/`max`, or null for unset/`balanced`/`adaptive`.
 */
export function resolveReviewEffort(
  effort: ReviewEffort | null | undefined,
): ReviewEffortPreset | null {
  if (effort === 'lite') return { ...REVIEW_EFFORT_PRESETS.lite };
  if (effort === 'max') return { ...REVIEW_EFFORT_PRESETS.max };
  return null;
}

/**
 * Deterministic, side-effect-free routing for the `adaptive` effort preset.
 * No model calls or I/O: docs-only PRs route to `lite`, high-risk PRs route to
 * `max`, and everything else (including missing/unavailable risk signals)
 * falls back to `balanced`. High risk takes precedence over docs-only so an
 * explicitly risky diff is never under-reviewed.
 * @param signals - Deterministic diff signals for the current PR.
 * @returns The concrete effort preset to apply for this review.
 */
export function resolveAdaptiveReviewEffort(
  signals?: AdaptiveReviewEffortSignals,
): AdaptiveReviewEffort {
  if (signals?.highRisk === true) return 'max';
  if (signals?.docsOnly === true) return 'lite';
  return 'balanced';
}
