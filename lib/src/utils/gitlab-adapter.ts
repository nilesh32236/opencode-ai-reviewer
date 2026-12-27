import { createHash } from 'node:crypto';
import * as core from '@actions/core';
import { buildInlineCommentsWithSpillover } from '../jsonl-parser.js';
import type {
  HeadCIStatus,
  PlatformAdapter,
  ReviewCommentDetail,
  ReviewCommentThread,
  ReviewPostResult,
  ReviewThreadInfo,
} from '../platform/adapter.js';
import type {
  ChangedFile,
  IssueComment,
  IssueContext,
  PRContext,
  ReviewResult,
} from '../types/index.js';
import { CircuitBreaker, countHttpError } from './circuit-breaker.js';
import { getErrorStatus } from './errors.js';
import type { SuggestionAnchorContext } from './fix-payload.js';
import {
  MAX_FALLBACK_MAPPED_LINES,
  applyBodyNoiseBudget,
  parseDiffHunkLineTexts,
  resolveNoiseBudget,
  stripNoiseBudget,
} from './github.js';
import {
  filterIssuesByFingerprints,
  fingerprintForIssueFull,
  withFingerprintMarker,
} from './inline-fingerprint.js';
import { getLabelColor } from './label-color.js';
import { redactReviewResult, redactSecrets } from './redact.js';
import { withRetry } from './retry.js';
import { capInlineComments } from './review-body.js';
import type { InlineCommentPayload } from './review-body.js';
import { buildInlinePrelude, buildReviewBody } from './review-body.js';
import type { ReviewBodyOptions } from './review-body.js';
import { sanitizeString } from './sanitize.js';

/**
 * Single-flight registry for marker-based comment upserts (postOrUpdateComment),
 * shared across GitLabAdapter instances so concurrent webhook events collapse
 * onto one create-or-update instead of racing read-then-write.
 */
const commentUpserts = new Map<
  string,
  {
    body: string;
    pendingBody?: string;
    promise: Promise<{ action: 'created' | 'updated' | 'failed'; commentId: number }>;
  }
>();

/** Maximum diff payload (bytes) retained per file before truncation. */
const MAX_DIFF_BYTES_PER_FILE = 100_000;
/** Maximum files retained from an MR changes payload before truncation. */
const MAX_DIFF_FILES = 300;
/** Maximum raw diff text (bytes) parsed by getDiffLines before truncation. */
const MAX_DIFF_TEXT_BYTES = 512 * 1024;

/**
 * Coerce an optional fingerprint collection to a Set (fail-open: invalid
 * input yields an empty set so the dedup gate becomes a no-op).
 * @param value - Set or array of fingerprint/legacy-key strings.
 * @returns A Set of strings (possibly empty).
 * @since NEXT
 */
function toGitLabFingerprintSet(value: Set<string> | string[] | undefined): Set<string> {
  try {
    if (value instanceof Set) return value;
    if (Array.isArray(value)) {
      // ⚡ Bolt: Use a single-pass loop instead of `.filter()` to avoid intermediate array allocation
      const set = new Set<string>();
      for (const v of value) {
        if (typeof v === 'string') set.add(v);
      }
      return set;
    }
  } catch {
    // fall through to empty set
  }
  return new Set<string>();
}

/**
 * Measure a string's UTF-8 byte length. `String.length` counts UTF-16 code
 * units and undercounts non-ASCII text, so byte caps must use this helper.
 * @param text - String to measure.
 * @returns UTF-8 byte length.
 */
function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/**
 * Truncate a string to a UTF-8 byte budget without splitting a multi-byte
 * sequence (decoding re-emits a replacement character instead of corrupt
 * bytes, and callers re-align to a newline boundary afterwards).
 * @param text - String to truncate.
 * @param maxBytes - Maximum UTF-8 bytes to retain.
 * @returns Truncated string within the byte budget.
 */
function truncateToBytes(text: string, maxBytes: number): string {
  if (utf8ByteLength(text) <= maxBytes) return text;
  return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
}

/**
 * Parse a unified diff into a set of `file:line` strings covering the
 * new-side lines of each hunk. Hunk bodies are walked line by line (` ` and
 * `+` consume one new-side line; `-` consumes none) so only lines that
 * actually exist on the new side are reported.
 *
 * Fail-open fallback: when a hunk body yields fewer new-side lines than the
 * hunk header declares (truncated diff), the full header-declared range is
 * unioned in so valid positions are never dropped.
 *
 * @param diffText - Raw unified diff text (already truncated to the byte cap).
 * @returns Set of `file:line` strings for new-side lines in the diff.
 */
export function parseDiffHunkLines(diffText: string): Set<string> {
  const lines = new Set<string>();
  // Remaining allowance for declared-range positions invented below.
  let fallbackBudget = MAX_FALLBACK_MAPPED_LINES;
  let currentFile = '';
  const linesArray = diffText.split('\n');
  const hunkRegex = /^@@\s+-[0-9,]+\s+\+([0-9]+)(?:,([0-9]+))?\s+@@/;
  let hunkActive = false;
  let hunkStart = 0;
  let hunkCount = 0;
  let hunkWalked = 0;
  let newLine = 0;

  const flushHunk = (): void => {
    if (hunkActive && currentFile && hunkCount > 0 && hunkWalked < hunkCount) {
      // `hunkCount` comes from the diff header, which is PR-author-controlled
      // text. Unbounded, a single `@@ -1,1 +1,1000000000 @@` header with a
      // one-line body makes this loop allocate a billion Set entries and die
      // with `RangeError: Set maximum size exceeded`. Bound it by both an
      // explicit ceiling and the number of lines the diff actually contains
      // (the fallback exists to recover positions the body walk missed, so it
      // can never legitimately need more entries than there are lines).
      const span = Math.min(hunkCount, fallbackBudget);
      fallbackBudget -= span;
      for (let i = 0; i < span; i++) {
        lines.add(`${currentFile}:${hunkStart + i}`);
      }
    }
    hunkActive = false;
    hunkWalked = 0;
    hunkCount = 0;
  };

  for (const line of linesArray) {
    if (line.startsWith('\\')) continue;
    if (line.startsWith('Binary')) continue;

    if (line.startsWith('+++ b/')) {
      flushHunk();
      currentFile = line.substring(6).trim();
      continue;
    }
    if (line.startsWith('+++ /dev/null')) {
      flushHunk();
      currentFile = '';
      continue;
    }
    if (line.startsWith('diff --git') || line.startsWith('--- ')) {
      flushHunk();
      continue;
    }
    const match = hunkRegex.exec(line);
    if (match && currentFile) {
      flushHunk();
      hunkActive = true;
      hunkStart = Number.parseInt(match[1], 10);
      hunkCount = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
      hunkWalked = 0;
      newLine = hunkStart;
      continue;
    }
    if (match) {
      flushHunk();
      continue;
    }
    if (!hunkActive || !currentFile) continue;
    if (line.startsWith('+')) {
      lines.add(`${currentFile}:${newLine}`);
      newLine++;
      hunkWalked++;
    } else if (line.startsWith(' ')) {
      lines.add(`${currentFile}:${newLine}`);
      newLine++;
      hunkWalked++;
    } else if (line.startsWith('-')) {
      // Deletion: consumes no new-side line.
    } else if (line === '') {
      // Bare empty line renders an empty context line in unified diffs.
      if (hunkWalked < hunkCount) {
        lines.add(`${currentFile}:${newLine}`);
        newLine++;
        hunkWalked++;
      }
    } else {
      flushHunk();
    }
  }
  flushHunk();
  return lines;
}

/** GitLab adapter. */
export class GitLabAdapter implements PlatformAdapter {
  private circuitBreaker = new CircuitBreaker({
    failureThreshold: 5,
    successThreshold: 2,
    cooldownMs: 30000,
    name: 'GitLabAdapter',
    // Deterministic 4xx client errors (except 429) will never recover on retry,
    // so they should not trip the circuit. 5xx and persistent 429s do.
    shouldCountFailure: countHttpError,
  });

  private currentUserLogin: string | null = null;
  private currentUserLoginAt = 0;
  private currentUserTokenHash: string | null = null;
  /** TTL for the cached authenticated-user login (mirrors GitHubHelper). */
  private static readonly CURRENT_USER_TTL_MS = 10 * 60 * 1000;

  /**
   * Constructor.
   * @param token - GitLab personal access token for API authentication.
   * @param repo - Repository path with namespace (e.g. 'group/project').
   * @param apiUrl - apiUrl argument.
   * @returns Description.
   */
  constructor(
    private token: string,
    private repo: string,
    private apiUrl = 'https://gitlab.com/api/v4',
  ) {}

  private get projectPath(): string {
    return encodeURIComponent(this.repo);
  }

  private async api<T>(
    path: string,
    options: RequestInit = {},
    responseType?: 'json' | 'text',
    signal?: AbortSignal,
  ): Promise<T> {
    return this.request<T>(
      `${this.apiUrl}/projects/${this.projectPath}${path}`,
      options,
      responseType,
      signal,
    );
  }

  /**
   * Top-level (non-project-scoped) API request, e.g. `/user`. Shares
   * circuit-breaker/retry/timeout logic with {@link api} but omits the
   * `/projects/:id` prefix which would otherwise 404.
   *
   * @param path - Top-level API path beginning with `/` (e.g. `/user`).
   * @param options - Optional fetch options (method, body, headers).
   * @param responseType - When `text`, resolve the raw body instead of JSON.
   * @param signal - Optional AbortSignal to cancel the request.
   * @returns The parsed response body cast to `T`.
   */
  private async apiBase<T>(
    path: string,
    options: RequestInit = {},
    responseType?: 'json' | 'text',
    signal?: AbortSignal,
  ): Promise<T> {
    return this.request<T>(`${this.apiUrl}${path}`, options, responseType, signal);
  }

  private async request<T>(
    url: string,
    options: RequestInit = {},
    responseType?: 'json' | 'text',
    signal?: AbortSignal,
  ): Promise<T> {
    const path = url.startsWith(this.apiUrl) ? url.slice(this.apiUrl.length) : url;
    const method = (options.method ?? 'GET').toUpperCase();
    const isIdempotent =
      method === 'GET' || method === 'HEAD' || method === 'PUT' || method === 'DELETE';

    return this.circuitBreaker.call(() =>
      withRetry(
        async () => {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 30_000);
          const onAbort = () => controller.abort();
          if (signal) {
            // Guard against the signal already being aborted in the gap between
            // withRetry's top-of-loop check and this listener registration.
            if (signal.aborted) {
              controller.abort();
            } else {
              signal.addEventListener('abort', onAbort, { once: true });
            }
          }
          try {
            const res = await fetch(url, {
              ...options,
              signal: controller.signal,
              headers: {
                Authorization: `Bearer ${this.token}`,
                // Very old self-hosted GitLab instances only accept the legacy
                // header; send both (Bearer preferred) so callers work everywhere.
                // options.headers spread below still allows an explicit override.
                'PRIVATE-TOKEN': this.token,
                Accept: 'application/json',
                ...options.headers,
              },
            });

            this.checkRateLimit(res);

            if (!res.ok) {
              const body = await res.text();
              // SECURITY: same as the GitHub adapter — never echo upstream bodies
              // into user-facing errors; keep a redacted excerpt at debug level.
              core.debug(
                `GitLab API ${res.status} body on ${path}: ${sanitizeString(body.slice(0, 200))}`,
              );
              const err = new Error(`GitLab API ${res.status} on ${path}`);
              (err as Error & { status: number }).status = res.status;
              // Preserve response headers so withRetry can honor Retry-After hints.
              (err as Error & { headers?: Headers }).headers = res.headers;
              throw err;
            }

            if (res.status === 204 || method === 'HEAD') return undefined as T;
            return responseType === 'text' ? (res.text() as T) : res.json();
          } finally {
            clearTimeout(timeout);
            if (signal) {
              signal.removeEventListener('abort', onAbort);
            }
          }
        },
        {
          retryableStatuses: isIdempotent ? [429, 500, 502, 503, 504] : [429],
          retryUnknownStatus: isIdempotent,
          signal,
        },
      ),
    );
  }

  private checkRateLimit(res: Response): void {
    const remaining = res.headers.get('RateLimit-Remaining');
    const reset = res.headers.get('RateLimit-Reset');
    if (remaining !== null) {
      const remainingNum = Number.parseInt(remaining, 10);
      if (remainingNum <= 50) {
        const resetDate = reset
          ? new Date(Number.parseInt(reset, 10) * 1000).toISOString()
          : 'unknown';
        core.warning(
          `GitLab API rate limit low: ${remainingNum} remaining (resets at ${resetDate})`,
        );
      }
    }
    if (res.status === 429) {
      const retryAfter = res.headers.get('Retry-After');
      if (retryAfter) {
        core.warning(`GitLab API rate limited — retrying after ${retryAfter}s`);
      }
    }
  }

  /**
   * Paginate through GitLab API endpoints.
   * @param endpoint - API path relative to the project base (e.g. '/merge_requests').
   * @param options - Pagination and error-handling options.
   * @param options.perPage - Items requested per page (max 100).
   * @param options.maxPages - Maximum pages to fetch before stopping.
   * @param options.direction - options.direction argument.
   * @param options.throwOnError - When true, rethrow a page-fetch error instead of
   * silently returning partial data (default: false).
   * @param options.stopWhen - Predicate evaluated against the accumulated items after
   * each page; when it returns true, pagination stops early (default: never).
   * @param options.onTruncated - Optional hook invoked when a page fetch fails and
   * partial data is returned (only when throwOnError is false). Receives the
   * failed page number and the error so callers can log/metric the truncation.
   * When provided, the hook owns the log line and the generic truncation log
   * is demoted to debug so one event yields one warning.
   * @param signal - Optional AbortSignal to cancel the paginated fetch.
   * @returns Description.
   */
  async paginate<T>(
    endpoint: string,
    options?: {
      perPage?: number;
      maxPages?: number;
      direction?: 'asc' | 'desc';
      throwOnError?: boolean;
      stopWhen?: (items: T[]) => boolean;
      onTruncated?: (page: number, err: unknown) => void;
    },
    signal?: AbortSignal,
  ): Promise<T[]> {
    const perPage = options?.perPage ?? 100;
    const maxPages = options?.maxPages ?? 10;
    const stopWhen = options?.stopWhen;
    const allItems: T[] = [];
    let page = 1;

    while (page <= maxPages) {
      const separator = endpoint.includes('?') ? '&' : '?';
      let pagePath = `${endpoint}${separator}per_page=${perPage}&page=${page}`;
      // GitLab ignores GitHub's `direction` query param; order_by/sort must be
      // set explicitly so the 'asc' assumptions in callers hold on both platforms
      // (GitLab returns notes newest-first by default).
      if (options?.direction) {
        pagePath += `&order_by=created_at&sort=${options.direction}`;
      }
      try {
        const items = await this.api<T[]>(pagePath, {}, undefined, signal);
        allItems.push(...items);
        if (stopWhen?.(allItems)) break;
        if (items.length < perPage) break;
      } catch (err) {
        // Preserve cancellation semantics: an aborted caller signal (or an
        // AbortError from the transport) must propagate instead of being
        // downgraded to truncated partial data.
        if (
          signal?.aborted ||
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          throw err;
        }
        const truncationDetail = `Failed to fetch page ${page} for ${endpoint}: ${err instanceof Error ? err.message : err} (truncated:true, returned ${allItems.length} items from ${page - 1} pages)`;
        if (options?.throwOnError) {
          core.warning(truncationDetail);
          throw err;
        }
        try {
          options?.onTruncated?.(page, err);
        } catch {
          /* hook must never break pagination */
        }
        if (options?.onTruncated) {
          core.debug(truncationDetail);
        } else {
          core.warning(truncationDetail);
        }
        break;
      }
      page++;
    }

    return allItems;
  }

  // ─── MR Operations ──────────────────────────────────────

  /**
   * Get MR.
   * @param number - number argument.
   * @param options - Optional error/signal handling.
   * @param options.throwOnError - When true, rethrow a /changes fetch failure
   * instead of degrading to partial data (default: false, warn + continue).
   * @param signal - Optional AbortSignal to cancel the underlying requests.
   * @returns Description.
   */
  async getMR(
    number: number,
    options?: { throwOnError?: boolean },
    signal?: AbortSignal,
  ): Promise<PRContext> {
    const [mrResult, changesResult] = await Promise.allSettled([
      this.api<{
        iid: number;
        title: string;
        description: string | null;
        /** 'opened' | 'closed' | 'merged' | 'locked'. */
        state: string;
        source_branch: string;
        sha: string;
        target_branch: string;
        source_project?: { path_with_namespace?: string } | null;
        author: { username: string };
        labels: string[];
      }>(`/merge_requests/${number}`, {}, undefined, signal),
      this.api<{
        changes: Array<{
          new_path: string;
          old_path: string;
          new_file: boolean;
          renamed_file: boolean;
          deleted_file: boolean;
          diff: string;
        }>;
      }>(`/merge_requests/${number}/changes`, {}, undefined, signal),
    ]);

    if (mrResult.status === 'rejected') {
      throw mrResult.reason;
    }

    const mr = mrResult.value;
    // Coerce malformed /changes shapes (undefined/null/non-array on partial
    // failure) to [] instead of crashing on `.length` — but never silently:
    // a rejected or malformed payload means the review proceeds on partial
    // context, so warn with status like the truncation warns below.
    if (changesResult.status === 'rejected') {
      const status = getErrorStatus(changesResult.reason);
      const suffix = status !== undefined ? ` (status ${status})` : '';
      core.warning(
        `MR !${number} changes unavailable${suffix}: proceeding with partial context (truncated:true): ${changesResult.reason instanceof Error ? changesResult.reason.message : String(changesResult.reason)}`,
      );
      if (options?.throwOnError) throw changesResult.reason;
    }
    const rawChanges = changesResult.status === 'fulfilled' ? changesResult.value.changes : [];
    let changes = Array.isArray(rawChanges) ? rawChanges : [];
    if (!Array.isArray(rawChanges) && changesResult.status === 'fulfilled') {
      core.warning(
        `MR !${number} changes malformed: expected array, proceeding with partial context (truncated:true)`,
      );
      if (options?.throwOnError) {
        throw new Error(`MR !${number} changes payload malformed`);
      }
    }
    // Bound unbounded MR payloads: cap file count and per-file diff bytes so
    // large MRs neither truncate silently nor balloon LLM prompts / OOM.
    if (changes.length > MAX_DIFF_FILES) {
      core.warning(
        `MR !${number} changes truncated: ${changes.length} files exceeds cap of ${MAX_DIFF_FILES} (truncated:true)`,
      );
      changes = changes.slice(0, MAX_DIFF_FILES);
    }
    changes = changes.map((f) => {
      if (!f.diff || utf8ByteLength(f.diff) <= MAX_DIFF_BYTES_PER_FILE) return f;
      const truncatedDiff = truncateToBytes(f.diff, MAX_DIFF_BYTES_PER_FILE);
      const overflow = utf8ByteLength(f.diff) - utf8ByteLength(truncatedDiff);
      return {
        ...f,
        diff: `${truncatedDiff}\n... [truncated ${overflow} bytes]`,
      };
    });

    let linkedIssue: number | undefined;
    if (mr.description) {
      const match = mr.description.match(/(?:Fixes|Closes|Resolves)\s+#(\d+)/i);
      if (match) linkedIssue = Number.parseInt(match[1], 10);
    }

    return {
      number: mr.iid,
      title: mr.title,
      body: mr.description || '',
      headRef: mr.source_branch,
      headRepoFullName: mr.source_project?.path_with_namespace,
      headSha: mr.sha,
      baseRef: mr.target_branch,
      author: mr.author.username,
      // GitLab reports MR state as 'opened' | 'closed' | 'merged'. Carried
      // through so fix loops can stop pushing once an MR has been merged.
      state: mr.state,
      labels: mr.labels || [],
      changedFiles: changes.map((f) => ({
        path: f.new_path,
        status: f.deleted_file
          ? ('removed' as const)
          : f.new_file
            ? ('added' as const)
            : f.renamed_file
              ? ('renamed' as const)
              : ('modified' as const),
        additions: f.diff ? (f.diff.match(/^\+[^+]/gm) || []).length : 0,
        deletions: f.diff ? (f.diff.match(/^-[^-]/gm) || []).length : 0,
        patch: f.diff,
      })),
      linkedIssue,
    };
  }

  /**
   * Check if MR exists.
   * @param number - number argument.
   * @returns Description.
   */
  async isMR(number: number): Promise<boolean> {
    try {
      await this.api(`/merge_requests/${number}`, { method: 'HEAD' });
      return true;
    } catch (err) {
      const status = getErrorStatus(err);
      // Only 404 means "not an MR"; auth/rate-limit/server failures must
      // propagate instead of misrouting into the issue-API path.
      if (status === 404) return false;
      throw err;
    }
  }

  /**
   * Get default branch.
   * @returns Default branch name.
   */
  async getDefaultBranch(): Promise<string> {
    const project = await this.api<{ default_branch: string }>('');
    return project.default_branch;
  }

  // ─── Issue Operations ───────────────────────────────────

  /**
   * Get issue.
   * @param number - number argument.
   * @param options - Optional error/signal handling.
   * @param options.throwOnError - When true, rethrow a notes pagination failure
   * instead of degrading to partial comments (default: false, warn + continue).
   * @param signal - Optional AbortSignal to cancel the underlying requests.
   * @returns Description.
   */
  async getIssue(
    number: number,
    options?: { throwOnError?: boolean },
    signal?: AbortSignal,
  ): Promise<IssueContext> {
    const [issueResult, commentsResult] = await Promise.allSettled([
      this.api<{
        iid: number;
        title: string;
        description: string | null;
        labels: string[];
      }>(`/issues/${number}`, {}, undefined, signal),
      this.paginate<{
        id: number;
        author: { username: string };
        created_at: string;
        body: string;
      }>(
        `/issues/${number}/notes`,
        {
          throwOnError: options?.throwOnError,
          onTruncated: options?.throwOnError
            ? undefined
            : (page, err) =>
                core.warning(
                  `getIssue(${number}): notes truncated at page ${page} — review context may be incomplete: ${err instanceof Error ? err.message : String(err)}`,
                ),
        },
        signal,
      ),
    ]);

    if (issueResult.status === 'rejected') throw issueResult.reason;

    const issue = issueResult.value;
    let comments: Array<{
      id: number;
      author: { username: string };
      created_at: string;
      body: string;
    }> = [];
    if (commentsResult.status === 'fulfilled') {
      comments = commentsResult.value;
    } else {
      const status = getErrorStatus(commentsResult.reason);
      const suffix = status !== undefined ? ` (status ${status})` : '';
      core.warning(
        `getIssue(${number}): notes unavailable${suffix} — proceeding with partial context (truncated:true): ${commentsResult.reason instanceof Error ? commentsResult.reason.message : String(commentsResult.reason)}`,
      );
      if (options?.throwOnError) throw commentsResult.reason;
    }

    return {
      number: issue.iid,
      title: issue.title,
      body: issue.description || '',
      labels: issue.labels || [],
      comments: comments.map((c) => ({
        id: c.id,
        author: c.author.username,
        createdAt: c.created_at,
        body: c.body,
      })),
    };
  }

  /**
   * Get issue comments.
   * @param number - number argument.
   * @param options - Optional pagination options.
   * @param options.throwOnError - When true, rethrow a pagination error instead of
   * silently returning partial comments (default: false).
   * @returns Description.
   */
  async getIssueComments(
    number: number,
    options?: { throwOnError?: boolean },
  ): Promise<IssueComment[]> {
    const comments = await this.paginate<{
      id: number;
      author: { username: string };
      created_at: string;
      body: string;
    }>(`/issues/${number}/notes`, { throwOnError: options?.throwOnError });

    return comments.map((c) => ({
      id: c.id,
      author: c.author.username,
      createdAt: c.created_at,
      body: c.body,
    }));
  }

  // ─── Diff Operations ────────────────────────────────────

  /**
   * Get diff lines with an explicit availability flag so callers can
   * distinguish "diff unavailable" (fetch failed: skip inline attempts) from
   * "diff empty" (fetched fine, no new-side lines).
   * @param mrNumber - mrNumber argument.
   * @param signal - Optional AbortSignal to cancel the diff fetch.
   * @returns The parsed `file:line` set plus `failed` (true on fetch error).
   */
  async getDiffLinesWithStatus(
    mrNumber: number,
    signal?: AbortSignal,
  ): Promise<{ lines: Set<string>; lineTexts?: Map<string, string>; failed: boolean }> {
    try {
      const diffText = await this.api<string>(
        `/merge_requests/${mrNumber}/diff`,
        { headers: { Accept: 'text/plain' } },
        'text',
        signal,
      );
      // Slice at the last newline within the cap so the parser never sees a
      // partial trailing line (e.g. a cut `+++ b/` file header that would
      // poison currentFile, or a cut hunk header). Intact leading hunks still
      // expand to their full declared range (safe direction: allows extra
      // comments rather than dropping valid lines).
      let truncatedText = diffText;
      if (utf8ByteLength(diffText) > MAX_DIFF_TEXT_BYTES) {
        const byteTruncated = truncateToBytes(diffText, MAX_DIFF_TEXT_BYTES);
        const cutAt = byteTruncated.lastIndexOf('\n');
        truncatedText = cutAt > 0 ? byteTruncated.slice(0, cutAt) : byteTruncated;
        core.warning(
          `MR !${mrNumber} diff truncated: ${utf8ByteLength(diffText)} bytes exceeds cap of ${MAX_DIFF_TEXT_BYTES} (truncated:true)`,
        );
      }
      return {
        lines: parseDiffHunkLines(truncatedText),
        lineTexts: parseDiffHunkLineTexts(truncatedText),
        failed: false,
      };
    } catch (err) {
      const status = getErrorStatus(err);
      const suffix = status !== undefined ? ` (status ${status})` : '';
      core.warning(`Could not fetch MR diff for line validation${suffix}: ${String(err)}`);
      return { lines: new Set<string>(), failed: true };
    }
  }

  /**
   * Get diff lines.
   * @param mrNumber - mrNumber argument.
   * @param signal - Optional AbortSignal to cancel the diff fetch.
   * @returns Description.
   */
  async getDiffLines(mrNumber: number, signal?: AbortSignal): Promise<Set<string>> {
    const { lines } = await this.getDiffLinesWithStatus(mrNumber, signal);
    return lines;
  }

  /**
   * Get diff since SHA.
   * @param fromSha - Base commit SHA for the comparison.
   * @param toSha - toSha argument.
   * @returns Description.
   */
  async getDiffSince(fromSha: string, toSha: string): Promise<string> {
    try {
      /** Compare response type. */
      type CompareResponse = { diffs: Array<{ diff: string }> };
      const data = await this.api<CompareResponse>(
        `/repository/compare?from=${fromSha}&to=${toSha}`,
        { headers: { Accept: 'application/json' } },
        'json',
      );
      return (data.diffs || []).map((d) => d.diff).join('\n');
    } catch (err) {
      core.warning(
        `Could not fetch diff between ${fromSha.slice(0, 7)} and ${toSha.slice(0, 7)}: ${String(err)}`,
      );
      return '';
    }
  }

  // ─── Comment Listing & Replies ──────────────────────────

  /**
   * List review comments.
   * @param mrNumber - Merge request number (iid) within the project.
   * @param options - Optional behavior overrides.
   * @param options.perPage - Items requested per page (max 100).
   * @param options.maxPages - Maximum pages to fetch before stopping.
   * @param options.direction - options.direction argument.
   * @param signal - Optional AbortSignal to cancel the paginated fetch.
   * @returns Description.
   */
  async listReviewComments(
    mrNumber: number,
    options?: { perPage?: number; maxPages?: number; direction?: 'asc' | 'desc' },
    signal?: AbortSignal,
  ): Promise<Array<Record<string, unknown>>> {
    return this.paginate<Record<string, unknown>>(
      `/merge_requests/${mrNumber}/notes`,
      options,
      signal,
    );
  }

  /**
   * Create review comment reply.
   * @param mrNumber - Merge request number (iid) within the project.
   * @param commentId - Note/comment ID to target.
   * @param body - body argument.
   * @returns Description.
   */
  async createReviewCommentReply(mrNumber: number, commentId: number, body: string): Promise<void> {
    const discussion = await this.api<{ discussion_id?: string }>(
      `/merge_requests/${mrNumber}/notes/${commentId}`,
    );
    const discussionId = discussion?.discussion_id || String(commentId);
    await this.api(`/merge_requests/${mrNumber}/discussions/${discussionId}/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: redactSecrets(body) }),
    });
  }

  /**
   * List comments.
   * @param issueNumber - Issue number (iid) within the project.
   * @param options - Optional behavior overrides.
   * @param options.perPage - Items requested per page (max 100).
   * @param options.maxPages - Maximum pages to fetch before stopping.
   * @param options.direction - options.direction argument.
   * @param options.throwOnError - When true, rethrow a page-fetch error instead of
   * silently returning partial data (default: false).
   * @param options.stopWhen - Predicate evaluated against the accumulated comments
   * after each page; when it returns true, pagination stops early (default: never).
   * @param signal - Optional AbortSignal to cancel the paginated fetch.
   * @returns Description.
   */
  async listComments(
    issueNumber: number,
    options?: {
      perPage?: number;
      maxPages?: number;
      direction?: 'asc' | 'desc';
      throwOnError?: boolean;
      stopWhen?: (items: Array<Record<string, unknown>>) => boolean;
    },
    signal?: AbortSignal,
  ): Promise<Array<Record<string, unknown>>> {
    return this.paginate<Record<string, unknown>>(`/issues/${issueNumber}/notes`, options, signal);
  }

  /**
   * Post comment.
   * @param issueNumber - Issue number (iid) within the project.
   * @param body - body argument.
   * @returns Description.
   */
  async postComment(issueNumber: number, body: string): Promise<void> {
    await this.api(`/issues/${issueNumber}/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: redactSecrets(body) }),
    });
  }

  /**
   * Get the raw content of a file in the repository via the repository-files
   * API, avoiding a full merge request diff download.
   * @param _mrNumber - Merge request/PR number (unused; the files API is scoped
   * by project + ref instead).
   * @param filePath - Repository-relative path to the file.
   * @param ref - Optional git ref (branch, tag, or commit SHA). When omitted,
   * the default branch is used.
   * @returns Promise resolving to the file's UTF-8 content, or null when the
   * file does not exist at the given ref.
   */
  async getFileContent(_mrNumber: number, filePath: string, ref?: string): Promise<string | null> {
    const encodedPath = encodeURIComponent(filePath);
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    try {
      const data = await this.api<{ content?: string }>(`/repository/files/${encodedPath}${query}`);
      if (data.content === undefined) return null;
      const decoded = Buffer.from(data.content, 'base64').toString('utf-8');
      // Binary files decode with NUL bytes; reject them so callers fall back to
      // the MR diff hunk instead of embedding binary garbage in the LLM prompt.
      if (decoded.includes('\u0000')) return null;
      return decoded;
    } catch (err) {
      if (err instanceof Error && (err as Error & { status?: number }).status === 404) {
        return null;
      }
      throw err;
    }
  }

  // ─── Review Operations ──────────────────────────────────

  /**
   * Create a check run for a commit. GitLab has no Checks-API equivalent, so
   * this is a no-op used to satisfy the shared PlatformAdapter interface.
   * @param _name - Check run name (unused).
   * @param _headSha - Commit SHA (unused).
   * @param _conclusion - Check run conclusion (unused).
   * @param _output - Optional output (unused).
   * @param _output.title - Output title (unused).
   * @param _output.summary - Output summary (unused).
   * @param _output.text - Optional output details (unused).
   * @returns Resolves to a sentinel id of 0.
   */
  async createCheckRun(
    _name: string,
    _headSha: string,
    _conclusion: 'success' | 'failure' | 'neutral' | 'cancelled' | 'timed_out' | 'action_required',
    _output?: { title: string; summary: string; text?: string },
  ): Promise<{ id: number }> {
    return { id: 0 };
  }

  /**
   * Update an existing review comment in place. Not supported on GitLab —
   * no-op that throws a fail-open error so callers fall back to posting a
   * new thread as today.
   * @param _commentId - Review comment ID (unused).
   * @param _body - New comment body (unused).
   * @param _signal - Optional AbortSignal (unused).
   * @since NEXT
   */
  async updateReviewComment(
    _commentId: number,
    _body: string,
    _signal?: AbortSignal,
  ): Promise<void> {
    throw new Error('updateReviewComment is not supported on GitLab — post a new thread instead');
  }

  /**
   * Get the aggregated CI status for a commit SHA. GitLab pipeline status is
   * not yet mapped to the Checks-style rollup, so this returns an empty
   * (never-green) rollup — callers MUST fail closed and refuse `ready`
   * labels/merges until a real mapping lands.
   * @param commitSha - Exact head commit SHA queried.
   * @param _signal - Optional AbortSignal (unused, accepted for interface parity).
   * @returns Empty (never-green) CI status for the SHA.
   */
  async getHeadCIStatus(commitSha: string, _signal?: AbortSignal): Promise<HeadCIStatus> {
    const short =
      typeof commitSha === 'string' && commitSha.length > 0 ? commitSha.slice(0, 7) : 'none';
    core.warning(
      `getHeadCIStatus(${short}): GitLab CI rollup not implemented — reporting empty (not green)`,
    );
    return {
      commitSha,
      total: 0,
      successful: 0,
      failed: 0,
      pending: 0,
      skipped: 0,
      green: false,
      checks: [],
    };
  }

  /**
   * Post review.
   * @param mrNumber - Merge request number (iid) within the project.
   * @param _commitSha - Unused commit SHA placeholder (reserved for future use).
   * @param result - Review result to summarize.
   * @param postInlineComments - Whether to post the built inline comments.
   * @param suppressLowConfidence - suppressLowConfidence argument.
   * @param options - Optional display flags (e.g. deterministic function scores).
   * @param signal - Optional AbortSignal to cancel the review post.
   * @returns Description.
   */
  async postReview(
    mrNumber: number,
    _commitSha: string,
    result: ReviewResult,
    postInlineComments = true,
    suppressLowConfidence?: boolean,
    options?: ReviewBodyOptions,
    signal?: AbortSignal,
  ): Promise<ReviewPostResult> {
    signal?.throwIfAborted?.();
    // Egress boundary: redact here rather than trusting the caller. The MR
    // review body, its inline notes and the summary comment all derive from
    // `result`, so one redaction covers all three. `file`/`line` are preserved
    // so fingerprint and dedup anchors still match.
    const safeResult = redactReviewResult(result);
    const workingResult = suppressLowConfidence
      ? {
          ...safeResult,
          issues: safeResult.issues.filter((i) => i.confidence !== 'low'),
        }
      : safeResult;

    // Persistent fingerprint dedup (default on, fail-open): same gate as the
    // GitHub path so re-pushes never re-post identical findings.
    let dedupedIssues = workingResult.issues;
    try {
      if ((options?.dedupFingerprints ?? true) === true && postInlineComments) {
        const previous = toGitLabFingerprintSet(options?.previousFingerprints);
        const legacy = toGitLabFingerprintSet(options?.previousInlineKeys);
        if (previous.size > 0 || legacy.size > 0) {
          const inlineCandidates = workingResult.issues.filter((i) => i.inline === true);
          const { kept, skipped } = filterIssuesByFingerprints(inlineCandidates, previous, {
            enabled: true,
            legacyKeys: legacy,
          });
          if (skipped.length > 0) {
            const keptSet = new Set(kept);
            core.debug(
              `Skipping ${skipped.length} duplicate inline finding(s) already posted (fingerprints)`,
            );
            dedupedIssues = workingResult.issues.filter((i) => i.inline !== true || keptSet.has(i));
          }
        }
      }
    } catch (err) {
      core.warning(
        `Fingerprint dedup unavailable — posting all findings: ${err instanceof Error ? err.message : err}`,
      );
      dedupedIssues = workingResult.issues;
    }
    const dedupedResult = { ...workingResult, issues: dedupedIssues };

    let diffLines = new Set<string>();
    let suggestionAnchorContext: SuggestionAnchorContext | undefined;
    if (postInlineComments) {
      const diffStatus = await this.getDiffLinesWithStatus(mrNumber, signal);
      diffLines = diffStatus.lines;
      if (!diffStatus.failed) {
        suggestionAnchorContext = {
          diffLines,
          ...(diffStatus.lineTexts ? { lineTexts: diffStatus.lineTexts } : {}),
        };
      }
    }
    const inlineComments = postInlineComments
      ? capInlineComments(
          buildInlineCommentsWithSpillover(
            dedupedResult,
            diffLines,
            suppressLowConfidence,
            options?.emitFixPayload,
            resolveNoiseBudget(options),
            suggestionAnchorContext,
          ).comments as unknown as InlineCommentPayload[],
        ).comments
      : [];

    try {
      const queueByAnchor = new Map<string, string[]>();
      for (const issue of dedupedIssues) {
        if (issue.inline !== true) continue;
        try {
          const fp = fingerprintForIssueFull(issue);
          const anchor = `${String(issue.file ?? '').replace(/^\//, '')}:${issue.line}`;
          const queue = queueByAnchor.get(anchor);
          if (queue) queue.push(fp);
          else queueByAnchor.set(anchor, [fp]);
        } catch {
          // Fail-open: skip marker stamping for this issue.
        }
      }
      for (const comment of inlineComments) {
        const fp = queueByAnchor.get(`${comment.path}:${comment.line}`)?.shift();
        if (fp) comment.body = withFingerprintMarker(comment.body, fp);
      }
    } catch {
      // Fail-open: comments post without markers.
    }

    const placedInlineKeys = new Set<string>();
    for (const c of inlineComments) {
      placedInlineKeys.add(`${c.path}:${c.line}`);
    }
    const issuesForBody = postInlineComments
      ? dedupedResult.issues.filter(
          (i) => !i.inline || !placedInlineKeys.has(`${i.file.replace(/^\//, '')}:${i.line}`),
        )
      : dedupedResult.issues;
    const body = buildReviewBody(applyBodyNoiseBudget(dedupedResult, issuesForBody, options), {
      ...stripNoiseBudget(options),
      ...(suggestionAnchorContext
        ? { suggestionAnchorContext }
        : options?.suggestionAnchorContext
          ? { suggestionAnchorContext: options.suggestionAnchorContext }
          : {}),
    });

    const commentIds: Array<{
      file: string;
      line: number;
      commentId: number;
      nodeId?: string;
      side?: string;
    }> = [];

    // Post summary comment
    try {
      await this.api(
        `/merge_requests/${mrNumber}/notes`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ body: redactSecrets(body) }),
        },
        undefined,
        signal,
      );
    } catch (err) {
      core.warning(`Failed to post review body comment: ${err}`);
      return {
        success: false,
        method: 'failed',
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (inlineComments.length === 0) {
      return { success: true, method: 'body-only' };
    }

    // Fetch MR metadata once for diff_refs (avoid N+1)
    let baseSha = '';
    let headSha = '';
    try {
      const mrMeta = await this.api<{
        diff_refs?: { base_sha: string; head_sha: string; start_sha: string };
      }>(`/merge_requests/${mrNumber}`, {}, undefined, signal);
      if (mrMeta.diff_refs) {
        baseSha = mrMeta.diff_refs.base_sha;
        headSha = mrMeta.diff_refs.head_sha;
      }
    } catch (err) {
      core.warning(`Could not fetch MR metadata for SHA refs: ${err}`);
    }
    const startSha = baseSha || headSha;

    // Post inline comments as individual discussion threads
    for (const comment of inlineComments) {
      signal?.throwIfAborted?.();
      try {
        await this.api(
          `/merge_requests/${mrNumber}/discussions`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              body: comment.body,
              position: {
                position_type: 'text',
                base_sha: baseSha || startSha,
                head_sha: headSha || startSha,
                start_sha: startSha,
                new_path: comment.path,
                new_line: comment.line,
                old_line: comment.side === 'LEFT' ? comment.line : undefined,
              },
            }),
          },
          undefined,
          signal,
        );
        commentIds.push({
          file: comment.path,
          line: comment.line,
          commentId: 0,
          side: comment.side,
        });
      } catch (err) {
        if (err instanceof Error && (err as Error & { status: number }).status === 422) {
          const fallbackBody = buildInlinePrelude(
            comment.path,
            comment.line,
            redactSecrets(comment.body),
          );
          try {
            await this.api(
              `/merge_requests/${mrNumber}/notes`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ body: fallbackBody }),
              },
              undefined,
              signal,
            );
          } catch (fallbackErr) {
            core.warning(
              `Fallback comment for ${comment.path}:${comment.line} also failed: ${fallbackErr}`,
            );
          }
        } else {
          core.warning(`Inline comment for ${comment.path}:${comment.line} failed: ${err}`);
        }
      }
    }

    return { success: true, method: 'partial', commentIds };
  }

  /**
   * Post a single inline review comment immediately (streaming). GitLab
   * supports inline MR discussion notes; falls back to a plain note on failure.
   * @param mrNumber - Merge request number.
   * @param _commitSha - Head commit SHA.
   * @param comment - Inline comment payload.
   * @param comment.path - File path the comment anchors to.
   * @param comment.line - Diff line the comment anchors to.
   * @param comment.body - Comment body text.
   * @param comment.side - Diff side ('LEFT' or 'RIGHT').
   * @returns The created comment id, or null when the post fails.
   */
  async postInlineComment(
    mrNumber: number,
    _commitSha: string,
    comment: { path: string; line: number; body: string; side?: 'LEFT' | 'RIGHT' },
  ): Promise<{ commentId: number; nodeId?: string } | null> {
    try {
      const created = await this.api<{ id: number }>(`/merge_requests/${mrNumber}/notes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          // Egress boundary: this streamed path bypasses `postReview`.
          body: `**${comment.path}:${comment.line}** — ${redactSecrets(comment.body)}`,
          position: {
            position_type: 'text',
            new_path: comment.path,
            new_line: comment.line,
          },
        }),
      });
      return { commentId: created.id };
    } catch (err) {
      core.warning(
        `Streaming GitLab inline comment for ${comment.path}:${comment.line} failed: ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
  }

  /**
   * Post or update a streaming progress summary comment on a merge request.
   * @param mrNumber - Merge request number.
   * @param batchIndex - 1-based index of the batch that just completed.
   * @param totalBatches - Total number of batches.
   * @param findingCount - Number of findings posted so far.
   * @param lastFile - Optional last file reviewed.
   * @returns A promise that resolves once the progress comment is posted/updated.
   */
  async postStreamingProgress(
    mrNumber: number,
    batchIndex: number,
    totalBatches: number,
    findingCount: number,
    lastFile?: string,
  ): Promise<void> {
    const body = [
      '## ⏳ Review In Progress',
      '',
      `- **Batches:** ${batchIndex}/${totalBatches} complete`,
      `- **Findings so far:** ${findingCount}`,
      ...(lastFile ? [`- **Last file:** \`${lastFile}\``] : []),
      '',
      '_Streaming review — findings are posted as they are discovered._',
    ].join('\n');
    await this.postOrUpdateComment(mrNumber, '<!-- review-stream-progress -->', body);
  }

  // ─── Comment Operations ─────────────────────────────────

  /**
   * Post or update comment.
   * @param issueNumber - Issue number (iid) within the project.
   * @param marker - Idempotency marker identifying managed content.
   * @param body - body argument.
   * @returns Description.
   */
  async postOrUpdateComment(
    issueNumber: number,
    marker: string,
    body: string,
  ): Promise<{ action: 'created' | 'updated' | 'failed'; commentId: number }> {
    // Single-flight per (apiUrl, repo, issue, marker): the read-then-write below
    // is not atomic under concurrent webhook events; share one in-flight upsert
    // so duplicate marker comments are never created. The key includes apiUrl
    // and repo so two different providers/repositories with the same issue
    // number + marker never share (and suppress) an upsert.
    const key = `${this.apiUrl}\u0000${this.repo}\u0000${issueNumber}\u0000${marker}`;
    const existing = commentUpserts.get(key);
    if (existing) {
      // Identical in-flight work is deduplicated; a newer body for the same
      // marker is coalesced into a follow-up upsert once the first settles so
      // the newest concurrent update is eventually applied.
      if (existing.body === body) return existing.promise;
      existing.pendingBody = body;
      return existing.promise.then(async (first) => {
        const pending = existing.pendingBody;
        existing.pendingBody = undefined;
        if (pending === undefined) return first;
        return this.doPostOrUpdateComment(issueNumber, marker, pending);
      });
    }
    const entry: {
      body: string;
      pendingBody?: string;
      promise: Promise<{ action: 'created' | 'updated' | 'failed'; commentId: number }>;
    } = {
      body,
      pendingBody: undefined,
      promise: undefined as unknown as Promise<{
        action: 'created' | 'updated' | 'failed';
        commentId: number;
      }>,
    };
    entry.promise = (async () => {
      const first = await this.doPostOrUpdateComment(issueNumber, marker, body);
      const pending = entry.pendingBody;
      entry.pendingBody = undefined;
      if (pending === undefined) return first;
      return this.doPostOrUpdateComment(issueNumber, marker, pending);
    })().finally(() => {
      commentUpserts.delete(key);
    });
    commentUpserts.set(key, entry);
    return entry.promise;
  }

  private async doPostOrUpdateComment(
    issueNumber: number,
    marker: string,
    body: string,
  ): Promise<{ action: 'created' | 'updated' | 'failed'; commentId: number }> {
    try {
      // Egress boundary: redact the payload body. The marker is deliberately
      // left intact — it is the stable key used to find this note again.
      const markedBody = `${marker}\n\n${redactSecrets(body)}`;

      const allComments = await this.paginate<{ id: number; body: string }>(
        `/issues/${issueNumber}/notes`,
        { perPage: 100, maxPages: 10, throwOnError: true },
      );

      const existing = allComments.find((c) => c.body?.startsWith(marker));

      if (existing) {
        await this.api(`/issues/${issueNumber}/notes/${existing.id}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ body: markedBody }),
        });
        return { action: 'updated' as const, commentId: existing.id };
      }

      const created = await this.api<{ id: number }>(`/issues/${issueNumber}/notes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: markedBody }),
      });
      return { action: 'created' as const, commentId: created.id };
    } catch (err) {
      core.warning(
        `Failed to post or update comment on issue ${issueNumber}: ${err instanceof Error ? err.message : err}`,
      );
      throw err;
    }
  }

  /**
   * Create comment.
   * @param issueNumber - Issue number (iid) within the project.
   * @param body - body argument.
   * @returns Description.
   */
  async createComment(issueNumber: number, body: string): Promise<{ id: number }> {
    const created = await this.api<{ id: number }>(`/issues/${issueNumber}/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: redactSecrets(body) }),
    });
    return { id: created.id };
  }

  /**
   * Reply to review comment.
   * @param mrNumber - Merge request number (iid) within the project.
   * @param commentId - Note/comment ID to target.
   * @param body - body argument.
   * @returns Description.
   */
  async replyToReviewComment(
    mrNumber: number,
    commentId: number,
    body: string,
  ): Promise<{ id: number }> {
    const discussion = await this.api<{ discussion_id?: string }>(
      `/merge_requests/${mrNumber}/notes/${commentId}`,
    );
    const discussionId = discussion?.discussion_id || String(commentId);
    const result = await this.api<{ id: number }>(
      `/merge_requests/${mrNumber}/discussions/${discussionId}/notes`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: redactSecrets(body) }),
      },
    );
    return { id: result.id };
  }

  /**
   * Get review comment.
   * @param mrNumber - Merge request number (iid) within the project.
   * @param commentId - commentId argument.
   * @param signal - Optional AbortSignal to cancel the request.
   * @returns Description.
   */
  async getReviewComment(
    mrNumber: number,
    commentId: number,
    signal?: AbortSignal,
  ): Promise<ReviewCommentDetail> {
    return this.api<ReviewCommentDetail>(
      `/merge_requests/${mrNumber}/notes/${commentId}`,
      {},
      undefined,
      signal,
    );
  }

  /**
   * Get a single issue comment by ID.
   * @param issueNumber - Issue/PR number the comment belongs to.
   * @param commentId - Note ID.
   * @param signal - Optional AbortSignal to cancel the request.
   * @returns The raw issue comment (GitLab notes use author.username).
   */
  async getIssueComment(
    issueNumber: number,
    commentId: number,
    signal?: AbortSignal,
  ): Promise<{ id: number; body: string; user?: { login?: string } }> {
    const note = await this.api<{ id: number; body: string; author?: { username?: string } }>(
      `/issues/${issueNumber}/notes/${commentId}`,
      {},
      undefined,
      signal,
    );
    return { id: note.id, body: note.body, user: { login: note.author?.username } };
  }

  /**
   * Get review comment thread.
   * @param _commentId - _commentId argument.
   * @param _prNumber - Optional PR number (unused, thread reconstruction unsupported).
   * @param _signal - Optional AbortSignal (unused).
   * @returns Description.
   */
  async getReviewCommentThread(
    _commentId: number,
    _prNumber?: number,
    _signal?: AbortSignal,
  ): Promise<ReviewCommentThread> {
    core.warning('getReviewCommentThread not supported via GitLab REST API');
    return {
      comments: [],
      rootComment: { id: 0, author: '', body: '', isBot: false },
      filePath: '',
    };
  }

  /**
   * Create issue.
   * @param title - Title text for the created or updated resource.
   * @param body - Body markdown for the created or updated resource.
   * @param labels - labels argument.
   * @returns Description.
   */
  async createIssue(
    title: string,
    body: string,
    labels: string[],
  ): Promise<{ number: number; url: string } | null> {
    try {
      const result = await this.api<{ iid: number; web_url: string }>('/issues', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, description: body, labels }),
      });
      return { number: result.iid, url: result.web_url };
    } catch (err) {
      core.warning(`Failed to create issue: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  /**
   * Create PR.
   * @param title - Title text for the created or updated resource.
   * @param body - Body markdown for the created or updated resource.
   * @param head - Head ref (branch or SHA) for the comparison.
   * @param base - base argument.
   * @returns Description.
   */
  async createPR(
    title: string,
    body: string,
    head: string,
    base: string,
  ): Promise<{ number: number; url: string } | null> {
    try {
      const result = await this.api<{ iid: number; web_url: string }>('/merge_requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title,
          description: body,
          source_branch: head,
          target_branch: base,
        }),
      });
      return { number: result.iid, url: result.web_url };
    } catch (err) {
      core.warning(
        `Failed to create MR "${title}" (${head} → ${base}): ${err instanceof Error ? err.message : err}`,
      );
      return null;
    }
  }

  // ─── Label Operations ───────────────────────────────────

  /**
   * Add labels.
   * @param issueNumber - Issue number (iid) within the project.
   * @param labels - labels argument.
   * @returns Description.
   */
  async addLabels(issueNumber: number, labels: string[]): Promise<void> {
    const existing = await this.api<{ labels: string[] }>(`/issues/${issueNumber}`);
    const merged = [...new Set([...(existing.labels || []), ...labels])];
    await this.api(`/issues/${issueNumber}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ labels: merged.join(',') }),
    });
  }

  /**
   * Remove label.
   * @param issueNumber - Issue number (iid) within the project.
   * @param label - label argument.
   * @returns Description.
   */
  async removeLabel(issueNumber: number, label: string): Promise<void> {
    try {
      const current = await this.api<{ labels: string[] }>(`/issues/${issueNumber}`);
      const updated = (current.labels || []).filter((l: string) => l !== label);
      await this.api(`/issues/${issueNumber}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ labels: updated.join(',') }),
      });
    } catch (err) {
      const status = err instanceof Error ? (err as Error & { status: number }).status : undefined;
      if (status === 404) return;
      core.warning(
        `Failed to remove label "${label}" on #${issueNumber}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Set labels.
   * @param issueNumber - Issue number (iid) within the project.
   * @param add - When true, add the label(s); otherwise remove them.
   * @param remove - remove argument.
   * @returns Description.
   */
  async setLabels(issueNumber: number, add: string[], remove: string[]): Promise<void> {
    const current = await this.api<{ labels: string[] }>(`/issues/${issueNumber}`);
    const currentLabels = current.labels || [];
    const newLabels = [...currentLabels.filter((l: string) => !remove.includes(l)), ...add];
    await this.api(`/issues/${issueNumber}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ labels: newLabels.join(',') }),
    });
  }

  /**
   * Ensure labels exist.
   * @param labels - labels argument.
   * @returns Description.
   */
  async ensureLabels(labels: string[]): Promise<void> {
    for (const label of labels) {
      try {
        await this.api('/labels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: label, color: `#${getLabelColor(label)}`, description: '' }),
        });
      } catch (err) {
        core.debug(
          `Label creation for "${label}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // ─── Context ────────────────────────────────────────────

  /**
   * Gather context.
   * @param options - Optional behavior overrides.
   * @param options.issueNumber - Issue number (iid) scoping the request.
   * @param options.prNumber - options.prNumber argument.
   * @param signal - Optional AbortSignal to cancel the fan-out requests.
   * @returns Description.
   */
  async gatherContext(
    options: {
      issueNumber?: number;
      prNumber?: number;
    },
    signal?: AbortSignal,
  ): Promise<string> {
    const parts: string[] = [];

    let allNotes: Array<Record<string, unknown>> = [];
    if (options.prNumber) {
      allNotes = await this.paginate<Record<string, unknown>>(
        `/merge_requests/${options.prNumber}/notes`,
        undefined,
        signal,
      );
    }

    const [issue, mr] = await Promise.all([
      options.issueNumber
        ? this.getIssue(options.issueNumber, undefined, signal)
        : Promise.resolve(undefined),
      options.prNumber
        ? this.getMR(options.prNumber, undefined, signal)
        : Promise.resolve(undefined),
    ]);

    const reviewComments = allNotes as Array<{
      author: { username: string };
      body: string;
      created_at: string;
    }>;
    const reviews = allNotes as Array<{
      author: { username: string };
      state: string;
      body: string;
    }>;

    if (issue) {
      parts.push(`## Issue #${issue.number}`);
      parts.push('');
      parts.push(`**Title:** ${issue.title}`);
      if (issue.labels.length > 0) {
        parts.push(`**Labels:** ${issue.labels.join(', ')}`);
      }
      parts.push('');
      parts.push('### Description');
      parts.push('');
      parts.push(issue.body || 'No description.');
      parts.push('');

      if (issue.comments.length > 0) {
        parts.push('### Comments & Discussion');
        parts.push('');
        for (const c of issue.comments) {
          parts.push(`**@${c.author}** (${c.createdAt}):`);
          parts.push(c.body);
          parts.push('');
        }
      }
    }

    if (mr) {
      parts.push(`## MR #${mr.number}`);
      parts.push('');
      parts.push(`**Title:** ${mr.title}`);
      parts.push(`**Author:** ${mr.author}`);
      parts.push('');
      parts.push('### MR Description');
      parts.push('');
      parts.push(mr.body || 'No description.');
      parts.push('');

      if (reviewComments.length > 0) {
        parts.push('### Inline Review Comments');
        parts.push('');
        for (const rc of reviewComments) {
          parts.push(`**@${rc.author?.username || 'unknown'}** —`);
          parts.push(rc.body || '');
          parts.push('');
        }
      }

      const substantialReviews = reviews.filter((r) => r.body && r.body.trim().length > 0);
      if (substantialReviews.length > 0) {
        parts.push('### Reviews');
        parts.push('');
        for (const r of substantialReviews) {
          parts.push(`**@${r.author?.username || 'unknown'}** (${r.state}):`);
          parts.push(r.body || '');
          parts.push('');
        }
      }
    }

    return parts.join('\n');
  }

  /**
   * Close opencode PRs.
   * @param since - since argument.
   * @returns Description.
   */
  async closeOpenCodePRs(since?: string): Promise<void> {
    /** MR summary type. */
    type MRSummary = { iid: number; source_branch: string; created_at: string };
    const mrs = await this.paginate<MRSummary>('/merge_requests?state=opened', { perPage: 100 });
    const opencodeMRs = mrs.filter(
      (mr) => mr.source_branch?.startsWith('opencode/') && (!since || mr.created_at >= since),
    );
    for (const mr of opencodeMRs) {
      try {
        await this.api(`/merge_requests/${mr.iid}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ state_event: 'close' }),
        });
        core.info(`Closed auto-created MR #${mr.iid} (${mr.source_branch})`);
      } catch (err) {
        core.warning(
          `Could not close MR #${mr.iid}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /**
   * Merge MR.
   * @param mrNumber - mrNumber argument.
   * @param signal - Optional AbortSignal to cancel the request.
   * @returns Description.
   */
  async mergeMR(mrNumber: number, signal?: AbortSignal): Promise<boolean> {
    try {
      await this.api(
        `/merge_requests/${mrNumber}/merge`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        },
        undefined,
        signal,
      );
      return true;
    } catch (err) {
      const status = getErrorStatus(err);
      const suffix = status !== undefined ? ` (status ${status})` : '';
      core.warning(
        `Failed to merge MR !${mrNumber}${suffix}: ${err instanceof Error ? err.message : err}`,
      );
      return false;
    }
  }

  /**
   * Enable auto-merge.
   *
   * Performs no human-approval check on its own: autonomous callers must pass
   * an `authorization` evaluated via the merge-approval helpers. Fail-closed:
   * a denied result — or a missing `authorization` — refuses the merge
   * without any API call, directing the caller to the approval-gated merge
   * path.
   * @param mrNumber - mrNumber argument.
   * @param authorization - Evaluated merge authorization (required).
   * @returns Description.
   * @param authorization.authorized - True when the merge is authorized. A
   *   false or absent value refuses the merge before any API call.
   * @param authorization.reason - Optional human-readable reason recorded when
   *   authorization is denied.
   */
  async enableAutoMerge(
    mrNumber: number,
    authorization?: { authorized: boolean; reason?: string },
  ): Promise<boolean> {
    if (!authorization || !authorization.authorized) {
      core.warning(
        `Refusing auto-merge of MR !${mrNumber} without human approval: ${authorization?.reason ?? 'missing or denied merge authorization — autonomous merge paths must verify human approval first'}`,
      );
      return false;
    }
    try {
      await this.api(`/merge_requests/${mrNumber}/merge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ merge_when_pipeline_succeeds: true }),
      });
      return true;
    } catch (err) {
      const status = getErrorStatus(err);
      const suffix = status !== undefined ? ` (status ${status})` : '';
      core.warning(
        `Failed to enable auto-merge on MR !${mrNumber}${suffix}: ${err instanceof Error ? err.message : err}`,
      );
      return false;
    }
  }

  /**
   * Close issue.
   * @param issueNumber - Issue number (iid) within the project.
   * @param comment - comment argument.
   * @param signal - Optional AbortSignal to cancel the request.
   * @returns Description.
   */
  async closeIssue(issueNumber: number, comment?: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.api(
        `/issues/${issueNumber}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ state_event: 'close' }),
        },
        undefined,
        signal,
      );
    } catch (err) {
      core.warning(
        `Failed to close issue ${issueNumber}: ${err instanceof Error ? err.message : err}`,
      );
      return;
    }

    if (comment) {
      try {
        await this.api(
          `/issues/${issueNumber}/notes`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ body: redactSecrets(comment) }),
          },
          undefined,
          signal,
        );
      } catch (err) {
        core.warning(
          `Failed to post close comment on issue ${issueNumber}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
  }

  // ─── Review Threads ─────────────────────────────────────

  /**
   * Get review threads.
   * @param _mrNumber - _mrNumber argument.
   * @returns Description.
   */
  async getReviewThreads(_mrNumber: number): Promise<ReviewThreadInfo[]> {
    core.warning('getReviewThreads not fully supported via GitLab REST API');
    return [];
  }

  /**
   * Resolve review thread.
   * @param _threadId - _threadId argument.
   * @returns Description.
   */
  async resolveReviewThread(_threadId: string): Promise<void> {
    core.warning('resolveReviewThread not supported for GitLab');
  }

  /**
   * Minimize review comment.
   * @param _commentId - Unused comment ID placeholder (reserved for future use).
   * @param _classifier - _classifier argument.
   * @returns Description.
   */
  async minimizeReviewComment(
    _commentId: string,
    _classifier: 'SPAM' | 'ABUSE' | 'OFF_TOPIC' | 'OUTDATED' | 'RESOLVED' | 'DUPLICATE',
  ): Promise<void> {
    core.warning('minimizeReviewComment not supported for GitLab');
  }

  /**
   * Get bot review threads.
   * @param _mrNumber - _mrNumber argument.
   * @returns Description.
   */
  async getBotReviewThreads(_mrNumber: number): Promise<ReviewThreadInfo[]> {
    return [];
  }

  /**
   * Get open human threads.
   * @param _mrNumber - _mrNumber argument.
   * @returns Description.
   */
  async getOpenHumanThreads(_mrNumber: number): Promise<string> {
    return '';
  }

  /**
   * Update MR.
   * @param mrNumber - Merge request number (iid) within the project.
   * @param updates - Matched update payloads to apply.
   * @param updates.title - New title text carried by the update.
   * @param updates.body - updates.body argument.
   * @returns Description.
   */
  async updateMR(mrNumber: number, updates: { title?: string; body?: string }): Promise<void> {
    const body: Record<string, string> = {};
    if (updates.title) body.title = updates.title;
    if (updates.body) body.description = updates.body;
    await this.api(`/merge_requests/${mrNumber}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  /**
   * Get current user.
   *
   * Resolves the authenticated identity via `GET /user` first and treats
   * `GITLAB_USER_LOGIN` as an unverified hint only: it is accepted solely as
   * a consistency check against the API-resolved username
   * (case-insensitive) and never adopted or cached on its own, because the
   * variable is frequently injected by CI templates or `.env` files that a
   * repository can influence. Unverified values are never cached under the
   * token hash.
   *
   * The login is cached scoped to the token hash with a 10-minute TTL so a
   * rotated token cannot inherit a previous identity. Call
   * {@link clearCurrentUserCache} on token rotation for immediate freshness.
   * @returns Current user login.
   */
  async getCurrentUser(): Promise<string> {
    const tokenHash = GitLabAdapter.hashToken(this.token);
    if (
      this.currentUserLogin &&
      this.currentUserTokenHash === tokenHash &&
      Date.now() - this.currentUserLoginAt < GitLabAdapter.CURRENT_USER_TTL_MS
    ) {
      return this.currentUserLogin;
    }

    try {
      const user = (await this.apiBase<{ username: string }>('/user', {}, 'json')) as {
        username: string;
      };
      const username: unknown = (user as { username?: unknown } | null | undefined)?.username;
      if (typeof username !== 'string' || username.length === 0) {
        throw new Error('GitLab /user missing username');
      }
      this.currentUserLogin = username;
      this.currentUserLoginAt = Date.now();
      this.currentUserTokenHash = tokenHash;
      const hint = process.env.GITLAB_USER_LOGIN?.trim();
      if (hint && hint.toLowerCase() !== username.toLowerCase()) {
        core.debug(
          'Ignoring GITLAB_USER_LOGIN hint: it disagrees with the API-resolved authenticated identity.',
        );
      }
      return username;
    } catch (err) {
      const status = getErrorStatus(err);
      const suffix = status !== undefined ? ` (status ${status})` : '';
      core.warning(
        `Failed to fetch GitLab current user${suffix}, falling back to opencode-reviewer[bot]: ${err instanceof Error ? err.message : err}`,
      );
      this.currentUserLogin = 'opencode-reviewer[bot]';
      // Do not cache the fallback identity: a transient /user failure must
      // not pin a bot identity under the token hash for the full TTL and
      // misclassify human threads as bot threads. loginAt stays 0 so the
      // next call retries the API.
      this.currentUserLoginAt = 0;
      this.currentUserTokenHash = tokenHash;
      return this.currentUserLogin;
    }
  }

  /**
   * Clear the cached authenticated-user login (e.g. after token rotation).
   */
  clearCurrentUserCache(): void {
    this.currentUserLogin = null;
    this.currentUserLoginAt = 0;
    this.currentUserTokenHash = null;
  }

  /**
   * Non-secret hash of a token for cache scoping (never logged).
   * @param token - The token to hash.
   * @returns A short hash string identifying the token.
   */
  private static hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex').slice(0, 16);
  }
}
