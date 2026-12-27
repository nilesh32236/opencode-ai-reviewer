import { describe, expect, it, vi } from 'vitest';

vi.mock('@actions/core', () => {
  const warning = vi.fn();
  const info = vi.fn();
  const debug = vi.fn();
  const setFailed = vi.fn();
  return { warning, info, debug, setFailed };
});

import * as core from '@actions/core';
import { validateConfig } from '../src/config.js';
import { PromptConfigSchema, ReviewConfigSchema } from '../src/types/schemas.js';
import {
  REVIEW_EFFORT_PRESETS,
  parseReviewEffort,
  resolveAdaptiveReviewEffort,
  resolveReviewEffort,
} from '../src/utils/review-effort.js';

describe('parseReviewEffort', () => {
  it('normalizes case and whitespace', () => {
    expect(parseReviewEffort('lite')).toBe('lite');
    expect(parseReviewEffort(' Lite ')).toBe('lite');
    expect(parseReviewEffort('BALANCED')).toBe('balanced');
    expect(parseReviewEffort('  balanced  ')).toBe('balanced');
    expect(parseReviewEffort('max')).toBe('max');
    expect(parseReviewEffort(' MAX ')).toBe('max');
    expect(parseReviewEffort('adaptive')).toBe('adaptive');
    expect(parseReviewEffort(' Adaptive ')).toBe('adaptive');
  });

  it('returns null for unset/invalid/non-string values', () => {
    expect(parseReviewEffort(undefined)).toBeNull();
    expect(parseReviewEffort(null)).toBeNull();
    expect(parseReviewEffort('')).toBeNull();
    expect(parseReviewEffort('turbo')).toBeNull();
    expect(parseReviewEffort('Lite!')).toBeNull();
    expect(parseReviewEffort(42)).toBeNull();
    expect(parseReviewEffort({})).toBeNull();
  });
});

describe('resolveReviewEffort', () => {
  it('returns a copy of the lite preset', () => {
    const resolved = resolveReviewEffort('lite');
    expect(resolved).toEqual({ batchSize: 2, maxLinesPerFile: 200, enableMetaVerification: false });
    expect(resolved).not.toBe(REVIEW_EFFORT_PRESETS.lite);
  });

  it('returns a copy of the max preset', () => {
    const resolved = resolveReviewEffort('max');
    expect(resolved).toEqual({ batchSize: 5, maxLinesPerFile: 800, enableMetaVerification: true });
    expect(resolved).not.toBe(REVIEW_EFFORT_PRESETS.max);
  });

  it('returns null for balanced/adaptive/unset (identity)', () => {
    expect(resolveReviewEffort('balanced')).toBeNull();
    expect(resolveReviewEffort('adaptive')).toBeNull();
    expect(resolveReviewEffort(null)).toBeNull();
    expect(resolveReviewEffort(undefined)).toBeNull();
  });

  it('exposes lite and max presets (no misleading balanced/adaptive entries)', () => {
    expect(Object.keys(REVIEW_EFFORT_PRESETS)).toEqual(['lite', 'max']);
  });
});

describe('resolveAdaptiveReviewEffort', () => {
  it('routes deterministic signals without side effects', () => {
    expect(resolveAdaptiveReviewEffort({ docsOnly: true, highRisk: false })).toBe('lite');
    expect(resolveAdaptiveReviewEffort({ docsOnly: false, highRisk: true })).toBe('max');
    expect(resolveAdaptiveReviewEffort({ docsOnly: false, highRisk: false })).toBe('balanced');
  });

  it('prefers high-risk escalation over docs-only and falls back to balanced on missing signals', () => {
    expect(resolveAdaptiveReviewEffort({ docsOnly: true, highRisk: true })).toBe('max');
    expect(resolveAdaptiveReviewEffort({})).toBe('balanced');
    expect(resolveAdaptiveReviewEffort()).toBe('balanced');
  });
});

describe('effort schema fail-open', () => {
  it('ReviewConfigSchema normalizes case and drops invalid effort instead of throwing', () => {
    expect(ReviewConfigSchema.parse({ effort: ' Lite ' }).effort).toBe('lite');
    expect(ReviewConfigSchema.parse({ effort: 'BALANCED' }).effort).toBe('balanced');
    expect(ReviewConfigSchema.parse({ effort: 'MAX' }).effort).toBe('max');
    expect(ReviewConfigSchema.parse({ effort: ' adaptive ' }).effort).toBe('adaptive');
    expect(ReviewConfigSchema.parse({ effort: 'turbo' }).effort).toBeUndefined();
    expect(ReviewConfigSchema.parse({}).effort).toBeUndefined();
  });

  it('PromptConfigSchema drops only the effort field on invalid values', () => {
    const parsed = PromptConfigSchema.parse({
      review: { systemPrompt: 'Be thorough', effort: 'turbo' },
    });
    expect(parsed.review?.effort).toBeUndefined();
    expect(parsed.review?.systemPrompt).toBe('Be thorough');
  });

  it('PromptConfigSchema normalizes case for effort', () => {
    const parsed = PromptConfigSchema.parse({ review: { effort: ' Lite ' } });
    expect(parsed.review?.effort).toBe('lite');
  });
});

describe('validateConfig effort', () => {
  it('accepts lite/balanced (case-insensitive)', () => {
    expect(validateConfig({ review: { effort: 'lite' } }).review?.effort).toBe('lite');
    expect(
      validateConfig({ review: { effort: ' Lite ' as unknown as 'lite' } }).review?.effort,
    ).toBe('lite');
    expect(validateConfig({ review: { effort: 'balanced' } }).review?.effort).toBe('balanced');
    expect(validateConfig({ review: { effort: 'max' } }).review?.effort).toBe('max');
    expect(validateConfig({ review: { effort: 'adaptive' } }).review?.effort).toBe('adaptive');
  });

  it('warns and drops invalid effort while keeping sibling fields', () => {
    const warning = vi.mocked(core.warning);
    warning.mockClear();
    const result = validateConfig({
      review: { systemPrompt: 'hi', effort: 'turbo' as unknown as 'lite' },
    });
    expect(result.review?.effort).toBeUndefined();
    expect(result.review?.systemPrompt).toBe('hi');
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('review.effort'));
  });
});
