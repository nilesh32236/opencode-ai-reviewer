/**
 * Publication-time anchor resolution for the Action's review path.
 *
 * A finding is a claim about a line of a file at a commit. By the time it is
 * published nothing binds those three together, so a line number can point at
 * unrelated code and be read as if it did not. On the previous head every one
 * of the four P1 anchors was wrong against the reviewed tree, and the review's
 * own two artifacts disagreed by 135 lines about where one function lived.
 *
 * This resolves each anchor against the content the review was actually
 * computed from — the proposed blobs staged by the workflow, falling back to
 * the checkout for files the PR did not touch — and marks anything that does
 * not line up as a stale anchor.
 *
 * Two properties matter more than the feature itself:
 *
 *   1. It never drops a finding. A real defect reported against a line that
 *      has since moved is still worth reading; it just has to be labelled as
 *      evidence about a past revision.
 *   2. It never claims a verification it did not perform. Only anchors whose
 *      captured source line was actually compared count towards
 *      `anchorsChecked`, so an unverified anchor cannot inflate that number
 *      into false assurance.
 */

import { promises as fs, existsSync } from 'node:fs';
import path from 'node:path';
import * as core from '@actions/core';
import { annotateDiffScope, resolveIssueAnchors } from '@opencode-pr-agent/lib';
import type { ReviewResult } from '@opencode-pr-agent/lib';

/**
 * Build a reader for file content at the reviewed commit.
 *
 * Proposed content is preferred for exactly the reason the secret scan prefers
 * it: the review checkout is pinned to the base sha, so a file this PR added
 * is missing there and a file it modified holds pre-change bytes. Reading the
 * checkout first would resolve anchors against the wrong revision for every
 * changed file — the same class of error as a stale line number, one level up.
 *
 * @param rootDir - Checkout root, used as the fallback.
 * @returns A reader that resolves proposed content before the checkout.
 */
export function createAnchorReader(rootDir: string): (file: string) => Promise<string | undefined> {
  const proposedRoot = process.env.OPENCODE_PROPOSED_CONTENT_DIR?.trim();
  const proposed = proposedRoot ? path.resolve(proposedRoot) : undefined;

  return async (file: string): Promise<string | undefined> => {
    if (!file || path.isAbsolute(file)) return undefined;

    if (proposed) {
      const candidate = path.resolve(proposed, file);
      // A finding path must stay inside the scan-only root; anything else is
      // not ours to read.
      if (candidate.startsWith(proposed + path.sep) && existsSync(candidate)) {
        try {
          return await fs.readFile(candidate, 'utf-8');
        } catch {
          // Fall through to the checkout rather than reporting the anchor
          // stale on a transient read error.
        }
      }
    }

    const checkout = path.resolve(rootDir, file);
    if (!checkout.startsWith(path.resolve(rootDir) + path.sep)) return undefined;
    try {
      return await fs.readFile(checkout, 'utf-8');
    } catch {
      return undefined;
    }
  };
}

/** Options controlling publication-time anchor resolution. */
export interface ApplyAnchorResolutionOptions {
  /**
   * Default-on deterministic checks. Set false to skip diff scoping and
   * quoted-line anchor verification entirely (legacy behavior).
   */
  enabled?: boolean;
  /** Changed `"path:line"` keys from the PR diff, reused from the cached fetch. */
  diffLines?: Set<string>;
  /** True when the diff fetch failed (range-only fallback with warning). */
  diffFailed?: boolean;
}

/**
 * Resolve every finding's anchor, deterministically scope findings to the PR
 * diff, and fold the counts back into the trust block.
 *
 * Mutates and returns the result so the call site reads as one step at
 * publication. Never throws and never drops a finding: out-of-diff and stale
 * findings are annotated with notes and remain readable. A missing/failed
 * diff skips scoping with a warning, and resolution failures leave findings
 * published.
 *
 * @param result - The result about to be published.
 * @param headSha - Commit the findings were computed against.
 * @param rootDir - Checkout root for the fallback reader.
 * @param opts - Opt-out and cached diff-scoping context.
 * @returns The same result, with anchor/diff annotations and updated trust.
 * @since NEXT
 */
export async function applyAnchorResolution(
  result: ReviewResult,
  headSha: string,
  rootDir: string,
  opts: ApplyAnchorResolutionOptions = {},
): Promise<ReviewResult> {
  if (opts.enabled === false) return result;
  if (result.issues.length === 0) return result;

  // 1. Deterministic diff-scoping (fail-open: skip on missing/failed diff).
  let scoped = false;
  try {
    if (opts.diffFailed) {
      core.warning(
        'Anchor diff scoping skipped: PR diff unavailable — falling back to range-only classification',
      );
    } else if (opts.diffLines instanceof Set && opts.diffLines.size > 0) {
      annotateDiffScope(result.issues, opts.diffLines);
      scoped = true;
    } else {
      core.warning(
        'Anchor diff scoping skipped: PR diff is empty — falling back to range-only classification',
      );
    }
  } catch {
    core.warning('Anchor diff scoping failed — keeping existing range-only classification');
  }

  // 2. Quoted-line / range anchor resolution (fail-open: never drops findings).
  try {
    const counts = await resolveIssueAnchors(result.issues, headSha, createAnchorReader(rootDir));
    if (!result.trust) return result;
    const outOfDiffFindings = scoped
      ? result.issues.filter((i) => i.diffScope === 'out-of-diff').length
      : undefined;
    result.trust = {
      ...result.trust,
      anchorsChecked: counts.checked,
      anchorsRangeChecked: counts.rangeChecked,
      staleAnchors: counts.stale,
      ...(outOfDiffFindings !== undefined ? { outOfDiffFindings } : {}),
    };
  } catch {
    // Leave the block at zero verified rather than guessing. A zero is a
    // truthful "we did not check"; a wrong positive is the thing this whole
    // mechanism exists to prevent. Diff-scope notes already stamped survive.
    if (result.trust) {
      result.trust = {
        ...result.trust,
        anchorsChecked: 0,
        anchorsRangeChecked: 0,
        staleAnchors: 0,
        ...(scoped
          ? {
              outOfDiffFindings: result.issues.filter((i) => i.diffScope === 'out-of-diff').length,
            }
          : {}),
      };
    }
  }
  return result;
}
