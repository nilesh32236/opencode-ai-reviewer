import { describe, expect, it, vi } from 'vitest';
import type { ReviewIssue } from '../src/types/index.js';
import { resolveIssueAnchors } from '../src/utils/anchor-resolve.js';
import { annotateDiffScope } from '../src/utils/github.js';
import { formatIssueBullet, formatIssueNotes } from '../src/utils/review-body.js';

vi.mock('@actions/core', () => ({
  warning: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
}));

const SHA = '3990d3891ff6dd0c0a14ba4ee68d49b4b8182694';

describe('annotateDiffScope', () => {
  it('marks findings inside changed hunks and annotates outside ones', () => {
    const issues = [
      { file: 'src/a.ts', line: 10 },
      { file: '/src/b.ts', line: 3 },
      { file: 'src/c.ts', line: 99 },
      { file: '', line: 0 },
    ];
    annotateDiffScope(issues, new Set(['src/a.ts:10', 'src/b.ts:3']));

    expect(issues[0].diffScope).toBe('in-diff');
    expect(issues[1].diffScope).toBe('in-diff');
    expect(issues[2].diffScope).toBe('out-of-diff');
    expect(issues[2].diffScopeNote).toContain('outside the PR changed hunks');
    expect(issues[3].diffScope).toBe('out-of-diff');
    expect(issues[3].diffScopeNote).toContain('no valid file:line');
  });

  it('fails open and leaves findings unchanged when the diff is empty or unavailable', () => {
    const issues = [{ file: 'src/a.ts', line: 10 }];
    expect(annotateDiffScope(issues, new Set())).toBe(issues);
    expect(annotateDiffScope(issues)).toBe(issues);
    expect(issues[0].diffScope).toBeUndefined();
  });
});

describe('anchor resolution text verification', () => {
  it('marks ok with textVerified true and counts only verified anchors', async () => {
    const issues = [
      { file: 'a.ts', line: 2, anchorText: 'const ok = 1;' },
      { file: 'a.ts', line: 3, anchorText: 'const moved = 9;' },
      { file: 'a.ts', line: 1 },
    ];
    const counts = await resolveIssueAnchors(issues, SHA, async () => 'a\nconst ok = 1;\nother\n');

    expect(issues[0].anchorStatus).toBe('ok');
    expect(issues[0].textVerified).toBe(true);
    expect(issues[1].anchorStatus).toBe('stale-anchor');
    expect(issues[1].anchorNote).toContain('no longer holds');
    expect(issues[2].anchorStatus).toBe('ok');
    expect(issues[2].textVerified).toBe(false);
    expect(counts.checked).toBe(1);
    expect(counts.rangeChecked).toBe(1);
    expect(counts.stale).toBe(1);
  });

  it('keeps findings when a per-issue resolution throws', async () => {
    const issues = [{ file: 'a.ts', line: 1, anchorText: 'x' }];
    await expect(
      resolveIssueAnchors(issues, SHA, async () => {
        throw new Error('boom');
      }),
    ).resolves.toMatchObject({ stale: 1 });
    expect(issues[0].anchorStatus).toBe('stale-anchor');
  });
});

describe('issue notes rendering', () => {
  it('renders out-of-diff and stale notes on bullets', () => {
    const issue = {
      type: 'issue',
      severity: 'minor',
      file: 'src/a.ts',
      line: 4,
      message: 'Finding.',
      diffScope: 'out-of-diff',
      diffScopeNote: 'line 4 of src/a.ts is outside the PR changed hunks',
      anchorStatus: 'stale-anchor',
      anchorNote: 'line 4 no longer holds the source line',
    } as ReviewIssue;
    const notes = formatIssueNotes(issue);
    expect(notes).toContain('outside the PR changed hunks');
    expect(notes).toContain('no longer holds');
    const bullet = formatIssueBullet(issue);
    expect(bullet).toContain('outside the PR changed hunks');
    expect(bullet).toContain('no longer holds');
  });

  it('leaves legacy bullets untouched when no notes are present', () => {
    const issue = {
      type: 'issue',
      severity: 'minor',
      file: 'src/a.ts',
      line: 4,
      message: 'Finding.',
    } as ReviewIssue;
    expect(formatIssueNotes(issue)).toBe('');
    expect(formatIssueBullet(issue)).not.toContain('⚠️');
  });
});
