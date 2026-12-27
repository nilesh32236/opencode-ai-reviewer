import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ReviewResult } from '@opencode-pr-agent/lib';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@actions/core', () => ({
  warning: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
}));

import { applyAnchorResolution } from '../src/anchor-resolution.js';

const dirs: string[] = [];

async function tempDirWith(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anchor-res-'));
  dirs.push(dir);
  for (const [file, content] of Object.entries(files)) {
    const full = path.join(dir, file);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf-8');
  }
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

function makeResult(issues: ReviewResult['issues']): ReviewResult {
  return {
    summary: 'Review.',
    verdict: { ready: false, reasoning: 'x' },
    strengths: [],
    issues,
    stats: { total: issues.length, critical: 0, important: 0, minor: issues.length },
    rawLines: [],
    failedLines: 0,
    trust: {
      headSha: 'abc1234',
      passes: [],
      unreadableInputs: 0,
      uncovered: [],
      candidatesConsidered: issues.length,
      candidatesDropped: 0,
      findingRetention: 1,
      exhaustive: true,
      failedClosed: false,
      anchorsChecked: 0,
      anchorsRangeChecked: 0,
      staleAnchors: 0,
      statement: 'ok',
    },
  };
}

describe('applyAnchorResolution', () => {
  it('scopes findings to the diff and verifies captured source lines by default', async () => {
    const dir = await tempDirWith({ 'src/a.ts': 'one\nconst ok = 1;\nthree\n' });
    const result = makeResult([
      {
        type: 'issue',
        severity: 'minor',
        file: 'src/a.ts',
        line: 2,
        message: 'm',
        anchorText: 'const ok = 1;',
      },
      {
        type: 'issue',
        severity: 'minor',
        file: 'src/a.ts',
        line: 3,
        message: 'm2',
        anchorText: 'three',
      },
      {
        type: 'issue',
        severity: 'minor',
        file: 'src/a.ts',
        line: 2,
        message: 'm3',
        anchorText: 'wrong line',
      },
    ]);

    await applyAnchorResolution(result, 'abc1234', dir, { diffLines: new Set(['src/a.ts:2']) });

    expect(result.issues[0].diffScope).toBe('in-diff');
    expect(result.issues[0].anchorStatus).toBe('ok');
    expect(result.issues[0].textVerified).toBe(true);
    expect(result.issues[1].diffScope).toBe('out-of-diff');
    expect(result.issues[1].diffScopeNote).toContain('outside the PR changed hunks');
    expect(result.issues[2].anchorStatus).toBe('stale-anchor');
    expect(result.issues[2].anchorNote).toContain('no longer holds');
    expect(result.issues).toHaveLength(3);
    expect(result.trust?.anchorsChecked).toBe(2);
    expect(result.trust?.staleAnchors).toBe(1);
    expect(result.trust?.outOfDiffFindings).toBe(1);
  });

  it('skips all checks when explicitly opted out', async () => {
    const dir = await tempDirWith({ 'src/a.ts': 'one\n' });
    const result = makeResult([
      {
        type: 'issue',
        severity: 'minor',
        file: 'src/a.ts',
        line: 1,
        message: 'm',
        anchorText: 'one',
      },
    ]);
    await applyAnchorResolution(result, 'abc1234', dir, {
      enabled: false,
      diffLines: new Set(['other.ts:1']),
    });
    expect(result.issues[0].diffScope).toBeUndefined();
    expect(result.issues[0].anchorStatus).toBeUndefined();
    expect(result.trust?.anchorsChecked).toBe(0);
  });

  it('falls back to range checks with a warning when diff fetch failed', async () => {
    const dir = await tempDirWith({ 'src/a.ts': 'one\n' });
    const result = makeResult([
      {
        type: 'issue',
        severity: 'minor',
        file: 'src/a.ts',
        line: 1,
        message: 'm',
        anchorText: 'one',
      },
    ]);
    await applyAnchorResolution(result, 'abc1234', dir, { diffFailed: true });
    expect(result.issues[0].diffScope).toBeUndefined();
    expect(result.issues[0].anchorStatus).toBe('ok');
    expect(result.trust?.outOfDiffFindings).toBeUndefined();
  });
});
