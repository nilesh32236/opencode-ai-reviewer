import * as fs from 'fs';
import * as readline from 'node:readline';
import * as path from 'path';
import type {
  AgentCategory,
  AgentFinding,
  AgentResult,
  Finding,
  FindingType,
  IssueFinding,
  ReviewIssue,
  ReviewResult,
  Severity,
  StrengthFinding,
  SummaryFinding,
  VerdictFinding,
} from './types/index.js';
import { looksLikeCode } from './utils/code-heuristic.js';
import { type SpilloverSummary, applyNoiseBudget } from './utils/filter-findings.js';
import {
  type SuggestionAnchorContext,
  buildFixPayload,
  formatFixPayloadMarkdown,
  normalizeSuggestedChange,
  validateSuggestionAgainstAnchor,
} from './utils/fix-payload.js';
import { sanitizeMarkdown } from './utils/markdown.js';
import {
  formatConfidenceLabel,
  formatReachabilityLabel,
  getSeverityBadge,
  getSeverityPriority,
} from './utils/review-body.js';

const VALID_TYPES: FindingType[] = ['summary', 'verdict', 'strength', 'issue'];
const VALID_SEVERITIES: Severity[] = ['critical', 'important', 'minor'];

const MARKDOWN_FENCE_START_REGEX = /```[a-zA-Z0-9-]*\n?/g;
const MARKDOWN_FENCE_END_REGEX = /```\s*$/;

/**
 * Strip markdown code fences from a string.
 * @param content - The string to strip fences from.
 * @returns The string with markdown fences removed.
 */
export function stripMarkdownFences(content: string): string {
  return content
    .replace(MARKDOWN_FENCE_START_REGEX, '')
    .replace(MARKDOWN_FENCE_END_REGEX, '')
    .trim();
}

/**
 * Parse a JSONL file containing review findings and return a structured ReviewResult.
 * The file is read line-by-line; invalid or unparseable lines are counted but skipped.
 * Returns an empty result if the file does not exist.
 *
 * Line handling contract (shared with parseJsonlString):
 * - Each line is trimmed with `String.prototype.trim()` before parsing, so a UTF-8
 *   BOM (U+FEFF) prefix on any line is removed and the line parses normally.
 * - Lines that are blank after trimming are skipped entirely.
 * - Lines that begin with a markdown fence (triple backtick) are skipped.
 * - Zero-width characters such as U+200B (ZWSP) are NOT part of ECMAScript's
 *   WhiteSpace set, so `.trim()` leaves them in place; a line consisting only of
 *   such characters fails `JSON.parse` and is counted as a failed line.
 *
 * @param filePath - Path to the JSONL file to parse.
 * @returns A Promise resolving to a ReviewResult with parsed findings.
 */
export async function parseJsonlFile(filePath: string): Promise<ReviewResult> {
  const absolutePath = path.resolve(filePath);

  const stream = fs.createReadStream(absolutePath, 'utf-8');

  const streamError = new Promise<never>((_, reject) => {
    stream.once('error', (err: NodeJS.ErrnoException) => {
      reject(err);
    });
  });

  const rl = readline.createInterface({
    input: stream,
    crlfDelay: Number.POSITIVE_INFINITY,
  });

  const parsePromise = (async () => {
    const state = new JsonlParserState();
    for await (const line of rl) {
      state.addLine(line);
    }
    return state.finish();
  })();

  try {
    return await Promise.race([streamError, parsePromise]);
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return emptyResult();
    }
    throw err;
  } finally {
    rl.close();
    stream.destroy();
  }
}

/**
 * A memory-efficient line iterator that yields substrings divided by newlines
 * without splitting the entire string into memory at once.
 *
 * @param content - The string content to iterate line by line.
 * @yields A substring representing a single line.
 */
function* iterateLines(content: string): IterableIterator<string> {
  let lastIndex = 0;
  while (true) {
    const index = content.indexOf('\n', lastIndex);
    if (index === -1) {
      yield content.substring(lastIndex);
      break;
    }
    yield content.substring(lastIndex, index);
    lastIndex = index + 1;
  }
}

/**
 * Parse a JSONL string containing review findings and return a structured ReviewResult.
 *
 * Line handling contract (shared with parseJsonlFile):
 * - Each line is trimmed with `String.prototype.trim()` before parsing, so a UTF-8
 *   BOM (U+FEFF) prefix on any line is removed and the line parses normally.
 * - Lines that are blank after trimming are skipped entirely.
 * - Zero-width characters such as U+200B (ZWSP) are NOT part of ECMAScript's
 *   WhiteSpace set, so `.trim()` leaves them in place; a line consisting only of
 *   such characters fails `JSON.parse` and is counted as a failed line.
 *
 * @param content - The JSONL string to parse.
 * @returns A ReviewResult with parsed findings.
 */
export function parseJsonlString(content: string): ReviewResult {
  const state = new JsonlParserState();
  for (const line of iterateLines(content)) {
    state.addLine(line);
  }
  return state.finish();
}

/**
 * Coerce a raw `confidence` value from an agent's output into the canonical
 * string union. Accepts the string forms ('high' | 'medium' | 'low') directly
 * and converts numeric 0-1 confidence into a banded string. Returns undefined
 * for anything unrecognizable so the field can be dropped by the shared parser.
 * @param value - The raw confidence value (string, number, or undefined).
 * @returns The normalized confidence, or undefined when unrecognizable.
 */
export function normalizeAgentConfidence(value: unknown): 'high' | 'medium' | 'low' | undefined {
  if (typeof value === 'string' && ['high', 'medium', 'low'].includes(value)) {
    return value as 'high' | 'medium' | 'low';
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value >= 0.8) return 'high';
    if (value >= 0.5) return 'medium';
    return 'low';
  }
  return undefined;
}

/**
 * Preprocess agent JSONL content so the shared parser can consume it:
 * - stamps the originating `agent` category on every `issue` line (preferring
 *   an explicit `agent` field from the model output when present)
 * - coerces numeric `confidence` (0-1) into the string union
 * Malformed lines are left untouched and counted as failed lines downstream.
 * @param content - Raw agent JSONL content.
 * @param agent - The agent category to stamp when the output omits it.
 * @returns The preprocessed JSONL content.
 */
function preprocessAgentJsonl(content: string, agent: AgentCategory): string {
  const lines: string[] = [];
  for (const rawLine of iterateLines(content)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('```')) {
      lines.push(rawLine);
    } else {
      let parsedSuccessfully = false;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const record = parsed as Record<string, unknown>;
          if (record.type === 'issue') {
            const confidence = normalizeAgentConfidence(record.confidence);
            const stamped: Record<string, unknown> = {
              ...record,
              agent: typeof record.agent === 'string' ? record.agent : agent,
            };
            if (confidence !== undefined) stamped.confidence = confidence;
            lines.push(JSON.stringify(stamped));
            parsedSuccessfully = true;
          }
        }
      } catch {
        // Leave unparseable lines as-is; the shared parser counts them as failed.
      }
      if (!parsedSuccessfully) {
        lines.push(rawLine);
      }
    }
  }
  return lines.join('\n');
}

/**
 * Convert a parsed ReviewResult into an AgentResult for the given agent,
 * stamping the agent category onto each finding.
 * @param result - The parsed review result.
 * @param agent - The agent category that produced this output.
 * @param rawOutput - The raw JSONL content the result was parsed from.
 * @returns The structured AgentResult.
 */
function toAgentResult(result: ReviewResult, agent: AgentCategory, rawOutput: string): AgentResult {
  const findings: AgentFinding[] = result.issues.map((issue) => ({
    ...issue,
    agent: issue.agent ?? agent,
  }));
  return {
    agent,
    findings,
    strengths: result.strengths,
    rawOutput,
    durationMs: 0,
    tokensUsed: 0,
    failedLines: result.failedLines,
    success: true,
  };
}

/**
 * Parse a JSONL string containing a specialized agent's review findings into
 * an AgentResult. Accepts findings with or without an explicit `agent` field
 * (the provided category is stamped on when absent) and coerces numeric
 * confidence values into the canonical string union.
 * @param content - The agent's JSONL output.
 * @param agent - The agent category that produced this output.
 * @returns The structured AgentResult.
 */
export function parseAgentJsonlString(content: string, agent: AgentCategory): AgentResult {
  const processed = preprocessAgentJsonl(content, agent);
  const result = parseJsonlString(processed);
  return toAgentResult(result, agent, content);
}

/**
 * Incremental JSONL parser state shared by `parseJsonlFile` and
 * `parseJsonlString`. Accepted lines are fed in via {@link addLine} — trimming,
 * blank/fence skipping, and finding validation happen per line — and the
 * accumulated findings are materialized once with {@link finish}. Feeding the
 * streamed lines directly into the state avoids buffering every accepted raw
 * line before parsing, so a large file keeps only one live `rawLines` array
 * (the previous design held two copies for the lifetime of the parse).
 *
 * Line handling contract (shared by both entry points):
 * - Each line is trimmed with `String.prototype.trim()` before parsing, so a UTF-8
 *   BOM (U+FEFF) prefix on any line is removed and the line parses normally.
 * - Lines that are blank after trimming are skipped entirely.
 * - Lines that begin with a markdown fence (```) are skipped.
 * - Zero-width characters such as U+200B (ZWSP) are NOT part of ECMAScript's
 *   WhiteSpace set, so `.trim()` leaves them in place; a line consisting only of
 *   such characters fails `JSON.parse` and is counted as a failed line.
 */
class JsonlParserState {
  private readonly rawLines: string[] = [];
  private failedLines = 0;

  private summary: SummaryFinding | null = null;
  private verdict: VerdictFinding | null = null;
  private readonly strengths: StrengthFinding[] = [];
  private readonly issues: IssueFinding[] = [];

  private executiveSummary:
    | {
        purpose: string;
        riskLevel: 'low' | 'medium' | 'high';
        riskRationale: string;
        breakingChanges: string[];
      }
    | undefined;

  /**
   * Feed a single raw JSONL line into the parser state.
   * @param line - Raw line (may include surrounding whitespace or a BOM prefix).
   */
  addLine(line: string): void {
    // Trim before parse so BOM/whitespace-prefixed lines behave identically
    // across both entry points. rawLines stores the trimmed text.
    const trimmed = line.trim();
    if (!trimmed) return;
    // A line that is ONLY a markdown fence (optionally with a language tag) is
    // decorative wrapping — skip it entirely. A fence on the SAME line as JSONL
    // content (e.g. "```jsonl {"type":"summary",...}") is stripped so the line
    // still parses; this preserves multi-line fence blocks while not corrupting
    // literal "```" inside JSON string values (the blanket stripMarkdownFences
    // approach did corrupt those).
    const fenceOnly = /^```[a-zA-Z0-9_-]*\s*$/.test(trimmed);
    if (fenceOnly) return;
    const deFenced = trimmed.startsWith('```')
      ? trimmed.replace(/^```[a-zA-Z0-9_-]*\s*/, '')
      : trimmed;
    const content = deFenced.trim();
    if (!content) return;

    this.rawLines.push(content);

    try {
      const parsed = JSON.parse(content);

      // Handle executive_summary separately since it's not a standard FindingType
      if (parsed.type === 'executive_summary') {
        this.executiveSummary = {
          purpose: typeof parsed.purpose === 'string' ? parsed.purpose : '',
          riskLevel:
            typeof parsed.riskLevel === 'string' &&
            ['low', 'medium', 'high'].includes(parsed.riskLevel)
              ? (parsed.riskLevel as 'low' | 'medium' | 'high')
              : 'low',
          riskRationale: typeof parsed.riskRationale === 'string' ? parsed.riskRationale : '',
          breakingChanges: Array.isArray(parsed.breakingChanges)
            ? parsed.breakingChanges.filter((c: unknown) => typeof c === 'string')
            : [],
        };
        return;
      }

      const finding = validateAndNormalize(parsed);

      switch (finding.type) {
        case 'summary':
          this.summary = finding as SummaryFinding;
          break;
        case 'verdict':
          this.verdict = finding as VerdictFinding;
          break;
        case 'strength':
          this.strengths.push(finding as StrengthFinding);
          break;
        case 'issue':
          this.issues.push(finding as IssueFinding);
          break;
      }
    } catch {
      this.failedLines++;
    }
  }

  /**
   * Materialize the accumulated state into a structured ReviewResult.
   * @returns A ReviewResult with parsed findings.
   */
  finish(): ReviewResult {
    const counts = this.issues.reduce(
      (acc, i) => {
        if (i.severity === 'critical') acc.critical++;
        else if (i.severity === 'important') acc.important++;
        else if (i.severity === 'minor') acc.minor++;
        return acc;
      },
      { critical: 0, important: 0, minor: 0 },
    );

    const confidenceCounts = this.issues.reduce(
      (acc, i) => {
        if (i.confidence === 'high') acc.highConfidence++;
        else if (i.confidence === 'medium') acc.mediumConfidence++;
        else if (i.confidence === 'low') acc.lowConfidence++;
        return acc;
      },
      { highConfidence: 0, mediumConfidence: 0, lowConfidence: 0 },
    );

    return {
      summary: this.summary?.text || '',
      verdict: {
        ready: this.verdict?.ready ?? false,
        reasoning: this.verdict?.reasoning || '',
        autoFixable: this.verdict?.autoFixable ?? false,
        confidence: this.verdict?.confidence || 'low',
      },
      strengths: this.strengths.map((s) => ({
        type: 'strength' as const,
        file: s.file || '',
        line: s.line || 0,
        message: s.message,
      })),
      issues: this.issues.map((i) => ({
        type: 'issue' as const,
        severity: i.severity,
        file: i.file,
        line: i.line,
        message: i.message,
        suggestion: i.suggestion,
        suggestionCode: i.suggestionCode,
        inline: i.inline,
        previouslyReported: i.previouslyReported,
        theoreticalRisk: i.theoreticalRisk,
        entryPointPath: i.entryPointPath,
        confidence: i.confidence,
        category: i.category,
        agent: i.agent,
      })),
      stats: {
        total: this.issues.length,
        critical: counts.critical,
        important: counts.important,
        minor: counts.minor,
        highConfidence: confidenceCounts.highConfidence || undefined,
        mediumConfidence: confidenceCounts.mediumConfidence || undefined,
        lowConfidence: confidenceCounts.lowConfidence || undefined,
      },
      rawLines: this.rawLines,
      failedLines: this.failedLines,
      executiveSummary: this.executiveSummary,
    };
  }
}

/**
 * Return an empty ReviewResult with default values.
 * @returns An empty ReviewResult.
 */
export function emptyResult(): ReviewResult {
  return {
    summary: '',
    verdict: { ready: false, reasoning: '', autoFixable: false, confidence: 'low' },
    strengths: [],
    issues: [],
    stats: { total: 0, critical: 0, important: 0, minor: 0 },
    rawLines: [],
    failedLines: 0,
    failedBatches: 0,
    executiveSummary: {
      purpose: '',
      riskLevel: 'low',
      riskRationale: '',
      breakingChanges: [],
    },
  };
}

function validateAndNormalize(obj: Record<string, unknown>): Finding {
  if (!obj.type || !VALID_TYPES.includes(obj.type as FindingType)) {
    throw new Error(`Invalid or missing "type" field: ${obj.type}`);
  }

  switch (obj.type) {
    case 'summary':
      if (typeof obj.text !== 'string' || obj.text.trim().length === 0) {
        throw new Error('Summary finding must have a non-empty "text" field');
      }
      return { type: 'summary', text: obj.text.trim() } as SummaryFinding;

    case 'verdict':
      if (typeof obj.ready !== 'boolean') {
        throw new Error('Verdict finding must have a boolean "ready" field');
      }
      return {
        type: 'verdict',
        ready: obj.ready,
        reasoning: typeof obj.reasoning === 'string' ? obj.reasoning.trim() : '',
        autoFixable: typeof obj.autoFixable === 'boolean' ? obj.autoFixable : false,
        confidence:
          typeof obj.confidence === 'string' && ['high', 'medium', 'low'].includes(obj.confidence)
            ? (obj.confidence as 'high' | 'medium' | 'low')
            : 'low',
      } as VerdictFinding;

    case 'strength': {
      if (typeof obj.message !== 'string' || obj.message.trim().length === 0) {
        throw new Error('Strength finding must have a non-empty "message" field');
      }
      return {
        type: 'strength',
        file: typeof obj.file === 'string' ? obj.file : undefined,
        line: typeof obj.line === 'number' ? obj.line : undefined,
        message: obj.message.trim(),
      } as StrengthFinding;
    }

    case 'issue': {
      if (!VALID_SEVERITIES.includes(obj.severity as Severity)) {
        throw new Error(
          `Invalid severity: ${obj.severity}. Must be one of: ${VALID_SEVERITIES.join(', ')}`,
        );
      }
      if (typeof obj.file !== 'string' || obj.file.trim().length === 0) {
        throw new Error('Issue finding must have a non-empty "file" field');
      }
      if (typeof obj.line !== 'number' || obj.line < 1) {
        throw new Error('Issue finding must have a positive "line" number');
      }
      return {
        type: 'issue',
        severity: obj.severity as Severity,
        file: obj.file.trim(),
        line: obj.line,
        message: typeof obj.message === 'string' ? obj.message : '',
        suggestion: typeof obj.suggestion === 'string' ? obj.suggestion : undefined,
        suggestionCode: typeof obj.suggestionCode === 'string' ? obj.suggestionCode : undefined,
        inline: typeof obj.inline === 'boolean' ? obj.inline : false,
        previouslyReported:
          typeof obj.previouslyReported === 'boolean' ? obj.previouslyReported : undefined,
        theoreticalRisk: typeof obj.theoreticalRisk === 'boolean' ? obj.theoreticalRisk : undefined,
        entryPointPath: typeof obj.entryPointPath === 'string' ? obj.entryPointPath : undefined,
        confidence:
          typeof obj.confidence === 'string' && ['high', 'medium', 'low'].includes(obj.confidence)
            ? (obj.confidence as 'high' | 'medium' | 'low')
            : undefined,
        category: typeof obj.category === 'string' ? obj.category : undefined,
        agent:
          typeof obj.agent === 'string' &&
          ['security', 'performance', 'quality', 'logic'].includes(obj.agent)
            ? (obj.agent as AgentCategory)
            : undefined,
      } as IssueFinding;
    }

    default:
      throw new Error(`Unhandled finding type: ${obj.type}`);
  }
}

/** An inline review comment on a pull request diff. */
export interface InlineComment {
  path: string;
  line: number;
  side: string;
  body: string;
}

/**
 * Options controlling {@link buildInlineCommentsWithSpillover} (also accepted
 * as the third argument of {@link buildInlineComments} to avoid boolean-trap
 * misordering).
 */
export interface InlineCommentBuildOptions {
  /** When true, filters out issues with low confidence. */
  suppressLowConfidence?: boolean;
  /** Opt-in to appending a Fix-with-AI payload (default false). */
  emitFixPayload?: boolean;
  /**
   * Display noise budget: maximum inline comments posted (highest severity
   * first). The hidden tail is reported as spillover instead of being
   * silently dropped. Undefined = unlimited (legacy behavior).
   */
  maxVisibleFindings?: number;
  /** Alias for `maxVisibleFindings`; `maxVisibleFindings` wins when both set. */
  noiseBudget?: number;
  /**
   * Optional diff/anchor context used to validate one-click suggestion blocks
   * before rendering them inline. Absent preserves legacy behavior.
   * @since NEXT
   */
  suggestionAnchorContext?: SuggestionAnchorContext;
}

/** Result of building inline comments under a noise budget. */
export interface InlineCommentBuildResult {
  /** Built inline comments (severity-ordered when a budget cap applied). */
  comments: InlineComment[];
  /** Eligible issues cut by the budget (severity-ordered). */
  suppressed: ReviewIssue[];
  /** Severity-aware accounting of `suppressed`, if any. */
  spillover?: SpilloverSummary;
}

/**
 * Normalize the overloaded suppress/options arguments shared by the inline
 * comment builders.
 * @param suppressLowConfidence - Boolean flag or options object with build settings.
 * @param emitFixPayload - Opt-in to appending a Fix-with-AI payload.
 * @param maxVisibleFindings - Display noise budget capping visible inline comments.
 * @param suggestionAnchorContext - Optional diff/anchor validation context.
 * @returns Normalized suppress/emit/budget settings for the builders.
 */
function normalizeInlineBuildArgs(
  suppressLowConfidence?: boolean | InlineCommentBuildOptions,
  emitFixPayload?: boolean,
  maxVisibleFindings?: number,
  suggestionAnchorContext?: SuggestionAnchorContext,
): Required<Pick<InlineCommentBuildOptions, 'suppressLowConfidence' | 'emitFixPayload'>> &
  Pick<InlineCommentBuildOptions, 'maxVisibleFindings' | 'suggestionAnchorContext'> {
  if (typeof suppressLowConfidence === 'object' && suppressLowConfidence !== null) {
    return {
      suppressLowConfidence: suppressLowConfidence.suppressLowConfidence ?? false,
      emitFixPayload: suppressLowConfidence.emitFixPayload ?? emitFixPayload ?? false,
      maxVisibleFindings:
        suppressLowConfidence.maxVisibleFindings ??
        suppressLowConfidence.noiseBudget ??
        maxVisibleFindings,
      suggestionAnchorContext:
        suppressLowConfidence.suggestionAnchorContext ?? suggestionAnchorContext,
    };
  }
  return {
    suppressLowConfidence: suppressLowConfidence ?? false,
    emitFixPayload: emitFixPayload ?? false,
    maxVisibleFindings,
    suggestionAnchorContext,
  };
}

/**
 * Build the markdown body for a single inline finding.
 * @param issue - Eligible inline issue to render.
 * @param emitFix - Whether to append a Fix-with-AI payload.
 * @param suggestionAnchorContext - Optional diff/anchor validation context.
 * @returns The rendered comment body.
 */
function buildInlineCommentBody(
  issue: ReviewIssue,
  emitFix: boolean,
  suggestionAnchorContext?: SuggestionAnchorContext,
): string {
  let body = `${getSeverityBadge(issue.severity)} **[${getSeverityPriority(issue.severity)}] ${issue.severity.toUpperCase()}**: ${sanitizeMarkdown(issue.message)}${formatConfidenceLabel(issue.confidence)}${formatReachabilityLabel(issue)}`;
  let renderedSuggestion = false;
  let downgraded = false;

  const appendCodeSuggestion = (raw: string): void => {
    if (!suggestionAnchorContext) {
      body += `\n\n\`\`\`suggestion\n${raw.trim()}\n\`\`\``;
      renderedSuggestion = true;
      return;
    }
    const validation = validateSuggestionAgainstAnchor(issue, raw, suggestionAnchorContext);
    const safe = normalizeSuggestedChange(raw);
    if (validation.valid) {
      body += `\n\n\`\`\`suggestion\n${safe}\n\`\`\``;
    } else {
      const reason = validation.reason ?? 'suggestion could not be verified against the diff hunks';
      body += `\n\n\`\`\`\n${safe}\n\`\`\`\n\n> ℹ️ Not one-click applicable: ${sanitizeMarkdown(reason)}`;
      downgraded = true;
    }
    renderedSuggestion = true;
  };

  if (issue.suggestion) {
    body += `\n\n> 💡 **How to fix:** ${sanitizeMarkdown(issue.suggestion)}`;
  }
  if (issue.suggestionCode) {
    appendCodeSuggestion(issue.suggestionCode);
  } else if (issue.suggestion) {
    const suggestion = issue.suggestion.trim();
    if (suggestion.includes('\n')) {
      // Multi-line suggestion: check if it has diff-style +/- prefixes
      const rawLines = suggestion.split('\n');
      let hasDiffPrefixes = false;

      for (let i = 0; i < rawLines.length; i++) {
        const l = rawLines[i].trim();
        if (l) {
          if (l.startsWith('+') || l.startsWith('-')) {
            hasDiffPrefixes = true;
            break;
          }
        }
      }

      if (hasDiffPrefixes) {
        // Render diff-shaped content in a diff fence without intermediate arrays
        let diffSuggestion = '';
        for (let i = 0; i < rawLines.length; i++) {
          const l = rawLines[i];
          if (!l.trim()) continue;

          if (diffSuggestion.length > 0) diffSuggestion += '\n';
          diffSuggestion += l.startsWith('+') || l.startsWith('-') ? l : ` ${l}`;
        }
        body += `\n\n\`\`\`diff\n${diffSuggestion}\n\`\`\``;
      } else if (looksLikeCode(suggestion)) {
        // Multi-line code replacement — wrap as suggestion block
        appendCodeSuggestion(issue.suggestion);
      }
    } else if (looksLikeCode(suggestion)) {
      // Single-line code suggestion — use native GitHub suggestion block
      appendCodeSuggestion(issue.suggestion);
    }
  }

  if (emitFix === true || downgraded) {
    try {
      const payload = buildFixPayload(issue, suggestionAnchorContext);
      // Legacy body above may already render a suggestion/plain code block;
      // skip the payload code in that case and keep only the Fix-with-AI prompt.
      if (renderedSuggestion || body.includes('```suggestion')) {
        payload.suggestedChange = undefined;
      }
      const rendered = formatFixPayloadMarkdown(
        payload,
        suggestionAnchorContext ? `${issue.file}:${issue.line}` : undefined,
        suggestionAnchorContext,
      );
      if (rendered) body += `\n\n${rendered}`;
    } catch {
      // Fail-open: keep the plain comment when payload rendering fails.
    }
  }
  return body;
}

/**
 * Build inline review comments from issues in a ReviewResult, filtered to lines present in the diff.
 * Fail-open contract: an absent or empty `diffLines` set disables position
 * filtering (all inline candidates pass through). Callers on the batched
 * reviews-array path must pre-validate with
 * `validateInlinePositionsAgainstHunks` and short-circuit to summary-only
 * when `diffLines.size === 0` so an unavailable diff never attempts a
 * guaranteed-422 batched POST.
 * @param result - The review result containing issues.
 * @param diffLines - Optional set of "file:line" strings to filter inline comments to diff lines.
 * @param suppressLowConfidence - When true, filters out issues with low confidence. May also be
 * an options object `{ suppressLowConfidence, emitFixPayload, maxVisibleFindings, noiseBudget }`
 * to avoid boolean-trap misordering.
 * @param emitFixPayload - Opt-in to appending a Fix-with-AI payload (default false, legacy output unchanged).
 * @param maxVisibleFindings - Optional severity-ordered cap on posted inline comments
 * (highest severity first); the hidden tail is dropped here and should be surfaced
 * as spillover by the caller (see {@link buildInlineCommentsWithSpillover}).
 * Undefined = unlimited (legacy behavior).
 * @param suggestionAnchorContext - Optional diff/anchor validation context for
 * one-click suggestion blocks. Absent preserves legacy behavior.
 * @returns An array of inline comment objects.
 */
export function buildInlineComments(
  result: ReviewResult,
  diffLines?: Set<string>,
  suppressLowConfidence?: boolean | InlineCommentBuildOptions,
  emitFixPayload?: boolean,
  maxVisibleFindings?: number,
  suggestionAnchorContext?: SuggestionAnchorContext,
): InlineComment[] {
  return buildInlineCommentsWithSpillover(
    result,
    diffLines,
    suppressLowConfidence,
    emitFixPayload,
    maxVisibleFindings,
    suggestionAnchorContext,
  ).comments;
}

/**
 * Build inline review comments with severity-ordered noise-budget accounting.
 * Eligible issues (inline, on-diff, confidence-passing) are capped most-severe
 * first; the cut tail is returned as `suppressed`/`spillover` so callers can
 * surface a user-visible "+N more" summary (e.g. in the review body) instead
 * of silently dropping findings.
 * @param result - The review result containing issues.
 * @param diffLines - Optional set of "file:line" strings to filter inline comments to diff lines.
 * @param suppressLowConfidence - Boolean or options object (see {@link buildInlineComments}).
 * @param emitFixPayload - Opt-in to appending a Fix-with-AI payload.
 * @param maxVisibleFindings - Optional severity-ordered cap (unlimited when unset).
 * @param suggestionAnchorContext - Optional diff/anchor validation context for
 * one-click suggestion blocks. Absent preserves legacy behavior.
 * @returns Built comments plus any budget-suppressed issues and spillover summary.
 */
export function buildInlineCommentsWithSpillover(
  result: ReviewResult,
  diffLines?: Set<string>,
  suppressLowConfidence?: boolean | InlineCommentBuildOptions,
  emitFixPayload?: boolean,
  maxVisibleFindings?: number,
  suggestionAnchorContext?: SuggestionAnchorContext,
): InlineCommentBuildResult {
  const normalized = normalizeInlineBuildArgs(
    suppressLowConfidence,
    emitFixPayload,
    maxVisibleFindings,
    suggestionAnchorContext,
  );
  const suppress = normalized.suppressLowConfidence;
  const emitFix = normalized.emitFixPayload;

  const eligible: ReviewIssue[] = [];
  for (const issue of result.issues) {
    if (issue.inline !== true || !issue.line || issue.line < 1) continue;
    if (suppress && issue.confidence === 'low') continue;
    if (diffLines && diffLines.size > 0) {
      const key = `${issue.file.replace(/^\//, '')}:${issue.line}`;
      if (!diffLines.has(key)) continue;
    }
    eligible.push(issue);
  }

  const { visible, suppressed, spillover } = applyNoiseBudget(
    eligible,
    normalized.maxVisibleFindings,
  );

  const comments: InlineComment[] = [];
  for (const issue of visible) {
    comments.push({
      path: issue.file.replace(/^\//, ''),
      line: issue.line,
      side: 'RIGHT' as const,
      body: buildInlineCommentBody(issue, emitFix, normalized.suggestionAnchorContext),
    });
  }

  return spillover === undefined ? { comments, suppressed } : { comments, suppressed, spillover };
}

// `looksLikeCode` canonical implementation lives in
// `./utils/code-heuristic.js` (imported above); re-exported here for
// backward compatibility with any deep importers.
export { looksLikeCode } from './utils/code-heuristic.js';
