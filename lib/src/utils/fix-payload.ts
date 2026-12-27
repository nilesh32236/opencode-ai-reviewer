import type { ReviewIssue } from '../types/index.js';
import { looksLikeCode } from './code-heuristic.js';
import { escapeInlineCode, sanitizeMarkdown } from './markdown.js';
import { buildSafetyHoldComment, evaluateFixSafety, isDestructiveFix } from './safe-exec.js';

/**
 * Machine-readable fix payload for one-click Fix-with-AI / coding-agent handoff.
 * Pure template-only construction: no I/O, no network calls, no extra data sent.
 */
export interface FixPayload {
  /** Copy-pasteable Fix-with-AI prompt (template-only, privacy-safe). */
  prompt: string;
  /** Replacement code for a ```suggestion block, when the finding carries code-like content. */
  suggestedChange?: string;
  /** Files touched by the fix (single entry today). */
  files: string[];
  /**
   * Present when a suggestion could not be verified against the diff anchor or
   * target indentation and must render as a plain fenced block instead of a
   * one-click ```suggestion block.
   * @since NEXT
   */
  suggestionDowngradeReason?: string;
}

/**
 * Diff/anchor context used to verify that a one-click suggestion applies to a
 * real changed hunk with compatible indentation.
 * @since NEXT
 */
export interface SuggestionAnchorContext {
  /** Set of `"path:line"` keys present in the changed diff hunks (new side). */
  diffLines: ReadonlySet<string>;
  /** Optional new-side text of the finding's target line. */
  targetLineText?: string;
  /** Optional map from `"path:line"` to the new-side line text. */
  lineTexts?: ReadonlyMap<string, string> | Record<string, string>;
}

/** Outcome of {@link validateSuggestionAgainstAnchor}. @since NEXT */
export interface SuggestionValidationResult {
  /** True when the suggestion is safe to render as a one-click suggestion block. */
  valid: boolean;
  /** Human-readable downgrade reason when `valid` is false. */
  reason?: string;
}

/**
 * Normalize suggested code for rendering while preserving the first line's
 * leading indentation (which is significant for GitHub suggestion blocks).
 * Removes leading blank lines and trailing whitespace only.
 * @param value - Raw suggested change text.
 * @returns Normalized suggested change text.
 * @since NEXT
 */
export function normalizeSuggestedChange(value: string): string {
  return value.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/\s+$/, '');
}

function leadingWhitespace(value: string): string {
  const match = /^[ \t]*/.exec(value);
  return match ? match[0] : '';
}

function lookupLineText(
  key: string,
  context: SuggestionAnchorContext,
  issue: ReviewIssue,
): string | undefined {
  if (typeof context.targetLineText === 'string') return context.targetLineText;
  const texts = context.lineTexts;
  if (texts instanceof Map) {
    const value = texts.get(key);
    if (typeof value === 'string') return value;
  } else if (texts && typeof texts === 'object') {
    const value = (texts as Record<string, unknown>)[key];
    if (typeof value === 'string') return value;
  }
  if (typeof issue?.anchorText === 'string') return issue.anchorText;
  return undefined;
}

function hasDiffAnchor(diffLines: ReadonlySet<string> | undefined, key: string): boolean {
  if (!diffLines) return false;
  if (typeof diffLines.has === 'function') return diffLines.has(key);
  if (Array.isArray(diffLines)) return diffLines.includes(key);
  return false;
}

/**
 * Validate that a one-click suggestion applies at a real changed-hunk anchor
 * and preserves the target line's indentation. Pure and fail-open: callers
 * that omit `context` retain legacy behavior (`valid: true`). Malformed input
 * or validation errors never throw — they return `valid: false` with a reason.
 * @param issue - The finding being rendered.
 * @param suggestedChange - Replacement code proposed for the finding.
 * @param context - Optional diff/anchor context; absent preserves legacy output.
 * @returns Validation result with a downgrade reason when invalid.
 * @since NEXT
 */
export function validateSuggestionAgainstAnchor(
  issue: ReviewIssue,
  suggestedChange: string,
  context?: SuggestionAnchorContext,
): SuggestionValidationResult {
  if (!context) return { valid: true };
  try {
    if (typeof suggestedChange !== 'string' || typeof issue?.file !== 'string') {
      return { valid: false, reason: 'malformed suggestion or anchor input' };
    }
    const line = issue.line;
    if (typeof line !== 'number' || !Number.isFinite(line) || line < 1 || issue.file.length === 0) {
      return { valid: false, reason: 'finding lacks a valid diff anchor' };
    }
    if (!context.diffLines) {
      return { valid: false, reason: 'diff context is malformed' };
    }
    const key = `${issue.file.replace(/^\//, '')}:${line}`;
    if (!hasDiffAnchor(context.diffLines, key)) {
      return { valid: false, reason: 'anchor is outside the changed diff hunks' };
    }
    const targetLine = lookupLineText(key, context, issue);
    if (targetLine === undefined) {
      return { valid: true };
    }
    const targetIndent = leadingWhitespace(targetLine);
    for (const replacementLine of suggestedChange.split(/\r?\n/)) {
      if (replacementLine.trim() === '') continue;
      const replacementIndent = leadingWhitespace(replacementLine);
      if (!replacementIndent.startsWith(targetIndent)) {
        return {
          valid: false,
          reason: 'replacement indentation conflicts with target line indentation',
        };
      }
    }
    return { valid: true };
  } catch {
    return { valid: false, reason: 'suggestion validation failed' };
  }
}

/**
 * Heuristic to determine if a suggestion string looks like code rather than prose.
 * Canonical implementation lives in `./code-heuristic.js`; this is a
 * backward-compatible alias so existing callers keep working.
 * @param suggestion - The suggestion string to evaluate.
 * @returns True when the suggestion is code-like enough for a suggestion block.
 */
export function isCodeLikeSuggestion(suggestion: string): boolean {
  return looksLikeCode(suggestion);
}

/**
 * Build a template-only Fix-with-AI prompt for a finding. Never performs an API
 * call, so a missing AI key simply yields the template prompt with no error.
 * @param issue - The finding to build a fix prompt for.
 * @returns A copy-pasteable prompt string for coding-agent handoff.
 */
export function buildFixWithAiPrompt(issue: ReviewIssue): string {
  const location = `${issue.file}:${issue.line}`;
  const hint = issue.suggestion?.trim() ? `\nSuggested direction: ${issue.suggestion.trim()}` : '';
  const code = issue.suggestionCode?.trim()
    ? `\nProposed replacement:\n${issue.suggestionCode.trim()}`
    : '';
  return (
    `Fix the ${issue.severity} finding at ${location}: ${issue.message}${hint}${code}\n` +
    `Keep the change minimal, preserve surrounding style, and do not introduce new APIs.`
  );
}

/**
 * Build a one-click Fix-with-AI payload for a finding. Fail-open: never throws
 * for malformed input — returns a prompt-only payload instead.
 * @param issue - The finding to convert into a fix payload.
 * @param context - Optional diff/anchor context used to validate one-click
 * suggestion applicability. Absent preserves legacy behavior.
 * @returns The fix payload with prompt, optional suggestedChange, and files.
 */
export function buildFixPayload(issue: ReviewIssue, context?: SuggestionAnchorContext): FixPayload {
  try {
    const files = [issue.file];
    const rawCode = issue.suggestionCode?.trim() ? (issue.suggestionCode as string) : undefined;
    const trimmedSuggestion = issue.suggestion?.trim();
    const rawSuggestion =
      !rawCode && trimmedSuggestion && isCodeLikeSuggestion(trimmedSuggestion)
        ? (issue.suggestion as string)
        : undefined;
    const candidate = rawCode ?? rawSuggestion;
    if (candidate) {
      const suggestedChange = context ? normalizeSuggestedChange(candidate) : candidate.trim();
      if (context) {
        const validation = validateSuggestionAgainstAnchor(issue, candidate, context);
        if (!validation.valid) {
          return {
            prompt: buildFixWithAiPrompt(issue),
            suggestedChange,
            suggestionDowngradeReason:
              validation.reason ?? 'suggestion could not be verified against the diff hunks',
            files,
          };
        }
      }
      return { prompt: buildFixWithAiPrompt(issue), suggestedChange, files };
    }
    return { prompt: buildFixWithAiPrompt(issue), files };
  } catch {
    // Fail-open: callers must always get a usable prompt-only payload.
    try {
      return { prompt: buildFixWithAiPrompt(issue), files: [issue.file] };
    } catch {
      return { prompt: 'Fix the reported finding with a minimal change.', files: [] };
    }
  }
}

/**
 * Render a fix payload as markdown: a 'suggestion' fenced block (when the
 * payload carries code-like `suggestedChange`) plus a collapsible Fix-with-AI
 * prompt for coding-agent handoff. All interpolated model text is sanitized
 * except the raw code inside the fenced block. Fail-open: returns '' on any error.
 * @param payload - The payload built by {@link buildFixPayload}.
 * @param anchor - Optional `file:line` anchor rendered into the `<summary>`
 * landmark so screen readers can distinguish repeated disclosures. Defaults
 * to the payload's first file when available.
 * @param context - Optional diff/anchor context used to verify the suggestion
 * before emitting a one-click suggestion block. Absent preserves legacy output.
 * @returns Markdown string, or '' when nothing renderable / on error.
 */
export function formatFixPayloadMarkdown(
  payload: FixPayload,
  anchor?: string,
  context?: SuggestionAnchorContext,
): string {
  try {
    const lines: string[] = [];
    if (payload.suggestedChange?.trim()) {
      // Neutralize inner fences so model-generated code containing ``` cannot
      // break out of the fenced block and inject markdown/HTML.
      const safe = normalizeSuggestedChange(payload.suggestedChange).replace(/```/g, '``\u200b`');
      let downgradeReason =
        typeof payload.suggestionDowngradeReason === 'string' &&
        payload.suggestionDowngradeReason.trim() !== ''
          ? payload.suggestionDowngradeReason.trim()
          : undefined;
      if (!downgradeReason && context) {
        let issue: ReviewIssue | undefined;
        if (typeof anchor === 'string' && anchor.trim() !== '') {
          const colon = anchor.lastIndexOf(':');
          if (colon > 0) {
            const line = Number.parseInt(anchor.slice(colon + 1), 10);
            issue = {
              type: 'issue',
              severity: 'minor',
              file: anchor.slice(0, colon),
              line,
              message: '',
            };
          }
        }
        const validation = issue
          ? validateSuggestionAgainstAnchor(issue, payload.suggestedChange, context)
          : { valid: false, reason: 'no diff anchor available' };
        if (!validation.valid) {
          downgradeReason =
            validation.reason ?? 'suggestion could not be verified against the diff hunks';
        }
      }
      if (downgradeReason) {
        lines.push('```');
        lines.push(safe);
        lines.push('```');
        lines.push(`> ℹ️ Not one-click applicable: ${sanitizeMarkdown(downgradeReason)}`);
      } else {
        lines.push('```suggestion');
        lines.push(safe);
        lines.push('```');
      }
    }
    if (payload.prompt?.trim()) {
      if (lines.length > 0) lines.push('');
      const rawAnchor = anchor ?? payload.files[0] ?? '';
      const summary = rawAnchor
        ? `Fix with AI for <code>${escapeInlineCode(rawAnchor)}</code>`
        : 'Fix with AI';
      lines.push(`<details><summary>${summary}</summary>`);
      lines.push('');
      lines.push(sanitizeMarkdown(payload.prompt.trim()));
      lines.push('');
      lines.push('</details>');
    }
    return lines.join('\n');
  } catch {
    return '';
  }
}

/**
 * Collect the scannable fix text for one finding (message + suggestion +
 * suggestion code). Used by the safety ceiling so destructive payloads are
 * held before they are proposed or applied.
 * @param issue - The finding to collect fix text for.
 * @returns Combined fix text (may be empty for text-only findings).
 */
export function collectFixText(issue: ReviewIssue): string {
  try {
    if (!issue || typeof issue !== 'object') return '';
    return [issue.message ?? '', issue.suggestion ?? '', issue.suggestionCode ?? '']
      .filter((s): s is string => typeof s === 'string' && s.trim() !== '')
      .join('\n');
  } catch {
    return '';
  }
}

/**
 * Check whether a finding's fix payload is destructive under the safety
 * ceiling. Pure local pattern match — no model call. Fail-open: missing or
 * malformed input returns false (treated as safe).
 * @param issue - The finding to classify.
 * @param allowlist - Optional `autofixSafety.destructiveAllowlist` entries.
 * @returns True when the payload matches a destructive pattern without cover.
 */
export function fixPayloadNeedsApproval(
  issue: ReviewIssue,
  allowlist?: readonly string[] | unknown,
): boolean {
  try {
    return isDestructiveFix(collectFixText(issue), allowlist);
  } catch {
    return false;
  }
}

/**
 * Build the manual-approval guidance posted when a fix payload is held.
 * Fail-open: never throws — returns a generic hold note on error.
 * @param issue - The held finding (for file context).
 * @param allowlist - Optional allowlist entries used in the evaluation.
 * @returns Markdown guidance comment body.
 */
export function buildFixApprovalPrompt(
  issue: ReviewIssue,
  allowlist?: readonly string[] | unknown,
): string {
  try {
    const verdict = evaluateFixSafety(collectFixText(issue), {
      destructiveAllowlist: allowlist,
      requireManualApproval: true,
    });
    const files = issue && typeof issue.file === 'string' ? [issue.file] : [];
    return buildSafetyHoldComment(verdict, files);
  } catch {
    return (
      '⚠️ Autofix held for manual approval.\n\n' +
      'Add an `autofix:approved` label or comment `/approve-fix` to proceed.'
    );
  }
}
