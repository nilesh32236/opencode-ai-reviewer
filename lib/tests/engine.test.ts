import * as cp from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfig, PRContext, ReviewIssue, ReviewResult } from '../src/types/index.js';
import { DEFAULT_CONFIG } from '../src/types/index.js';

const {
  mockMCPConnect,
  mockMCPDisconnect,
  mockMCPGetLibraryDocs,
  mockMCPManagerCtor,
  mcpState,
  mockGitHubGetPR,
  mockRunOpenCode,
  mockParseJsonlFile,
  mockEmptyResult,
  mockRunSCAScan,
  mockBuildReviewPrompt,
  mockBuildFixPrompt,
  mockBuildAuditPrompt,
  mockBuildAnalyzePrompt,
  mockBuildDocsPrompt,
  mockBuildSynthesisPrompt,
  mockBuildDescribePrompt,
  MockMCPManager,
  createMockAdapter,
} = vi.hoisted(() => {
  const _mockMCPConnect = vi.fn();
  const _mockMCPDisconnect = vi.fn();
  const _mockMCPGetLibraryDocs = vi.fn();
  const _mockMCPManagerCtor = vi.fn();
  const _mcpState = { imports: 0, failImport: false };
  const _mockGitHubGetPR = vi.fn();
  const _mockGitHubGetDiffSince = vi.fn().mockResolvedValue('');
  const _mockGitHubGetOpenHumanThreads = vi.fn().mockResolvedValue('');
  const _mockRunOpenCode = vi.fn();
  const _mockParseJsonlFile = vi.fn();
  const _mockRunSCAScan = vi.fn().mockResolvedValue([]);
  const _mockEmptyResult = vi.fn(() => ({
    summary: '',
    verdict: { ready: false, reasoning: '', autoFixable: false, confidence: 'low' as const },
    strengths: [],
    issues: [],
    stats: { total: 0, critical: 0, important: 0, minor: 0 },
    rawLines: [],
    failedLines: 0,
  }));
  const _mockBuildReviewPrompt = vi.fn(() => 'review prompt');
  const _mockBuildFixPrompt = vi.fn(() => 'fix prompt');
  const _mockBuildAuditPrompt = vi.fn(() => 'audit prompt');
  const _mockBuildAnalyzePrompt = vi.fn(() => 'analyze prompt');
  const _mockBuildDocsPrompt = vi.fn(() => 'docs prompt');
  const _mockBuildSynthesisPrompt = vi.fn(() => 'synthesis prompt');
  const _mockBuildDescribePrompt = vi.fn(() => 'describe prompt');

  class _MockMCPManager {
    constructor() {
      _mockMCPManagerCtor();
    }
    connect = _mockMCPConnect;
    disconnect = _mockMCPDisconnect;
    getLibraryDocs = _mockMCPGetLibraryDocs;
  }

  class _MockGitHubHelper {
    getPR = _mockGitHubGetPR;
  }

  function _createMockAdapter() {
    return {
      getMR: _mockGitHubGetPR,
      isMR: vi.fn().mockResolvedValue(true),
      getDefaultBranch: vi.fn().mockResolvedValue('main'),
      getIssue: vi.fn(),
      getIssueComments: vi.fn().mockResolvedValue([]),
      getIssueComment: vi.fn(),
      getDiffLines: vi.fn().mockResolvedValue(new Set<string>()),
      getDiffSince: _mockGitHubGetDiffSince,
      listReviewComments: vi.fn().mockResolvedValue([]),
      createReviewCommentReply: vi.fn(),
      listComments: vi.fn().mockResolvedValue([]),
      postComment: vi.fn(),
      postReview: vi.fn(),
      postOrUpdateComment: vi.fn(),
      createComment: vi.fn(),
      replyToReviewComment: vi.fn(),
      getReviewComment: vi.fn(),
      getReviewCommentThread: vi.fn(),
      createIssue: vi.fn(),
      createPR: vi.fn(),
      addLabels: vi.fn(),
      removeLabel: vi.fn(),
      setLabels: vi.fn(),
      ensureLabels: vi.fn(),
      gatherContext: vi.fn().mockResolvedValue(''),
      closeOpenCodePRs: vi.fn(),
      mergeMR: vi.fn(),
      enableAutoMerge: vi.fn(),
      closeIssue: vi.fn(),
      getReviewThreads: vi.fn().mockResolvedValue([]),
      resolveReviewThread: vi.fn(),
      minimizeReviewComment: vi.fn(),
      getBotReviewThreads: vi.fn().mockResolvedValue([]),
      getOpenHumanThreads: _mockGitHubGetOpenHumanThreads,
      updateMR: vi.fn(),
      getCurrentUser: vi.fn().mockResolvedValue('test-bot'),
      paginate: vi.fn().mockResolvedValue([]),
    };
  }

  return {
    mockMCPConnect: _mockMCPConnect,
    mockMCPDisconnect: _mockMCPDisconnect,
    mockMCPGetLibraryDocs: _mockMCPGetLibraryDocs,
    mockMCPManagerCtor: _mockMCPManagerCtor,
    mcpState: _mcpState,
    mockGitHubGetPR: _mockGitHubGetPR,
    mockRunOpenCode: _mockRunOpenCode,
    mockParseJsonlFile: _mockParseJsonlFile,
    mockEmptyResult: _mockEmptyResult,
    mockRunSCAScan: _mockRunSCAScan,
    mockBuildReviewPrompt: _mockBuildReviewPrompt,
    mockBuildFixPrompt: _mockBuildFixPrompt,
    mockBuildAuditPrompt: _mockBuildAuditPrompt,
    mockBuildAnalyzePrompt: _mockBuildAnalyzePrompt,
    mockBuildDocsPrompt: _mockBuildDocsPrompt,
    mockBuildSynthesisPrompt: _mockBuildSynthesisPrompt,
    mockBuildDescribePrompt: _mockBuildDescribePrompt,
    MockMCPManager: _MockMCPManager,
    createMockAdapter: _createMockAdapter,
  };
});

vi.mock('../src/mcp/client.js', () => ({
  get MCPManager() {
    mcpState.imports += 1;
    if (mcpState.failImport) {
      throw new Error('simulated MCP client load failure');
    }
    return MockMCPManager;
  },
}));

vi.mock('../src/utils/github.js', () => ({
  GitHubHelper: MockGitHubHelper,
}));

vi.mock('../src/opencode.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/opencode.js')>();
  return {
    ...actual,
    runOpenCode: mockRunOpenCode,
    getGitStatus: vi.fn(),
    ensureOutputDir: vi.fn(),
  };
});

vi.mock('../src/jsonl-parser.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/jsonl-parser.js')>();
  return {
    ...actual,
    parseJsonlFile: mockParseJsonlFile,
    emptyResult: mockEmptyResult,
  };
});

// Deterministic SCA pass is mocked so engine-level tests can assert the merge
// behavior without real OSV network calls.
vi.mock('../src/sca/index.js', () => ({
  runSCAScan: mockRunSCAScan,
  scaVulnerabilityToIssue: vi.fn((v: unknown) => v),
}));

vi.mock('../src/prompts/builder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/prompts/builder.js')>();
  return {
    ...actual,
    buildReviewPrompt: mockBuildReviewPrompt,
    buildFixPrompt: mockBuildFixPrompt,
    buildAuditPrompt: mockBuildAuditPrompt,
    buildAnalyzePrompt: mockBuildAnalyzePrompt,
    buildDocsPrompt: mockBuildDocsPrompt,
    buildSynthesisPrompt: mockBuildSynthesisPrompt,
    buildDescribePrompt: mockBuildDescribePrompt,
  };
});

vi.mock('@actions/core', () => ({
  info: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return {
    execFileSync: vi.fn(),
    spawnSync: vi.fn(),
    // execFile backs the codebase-index async git probes. A default
    // implementation is re-applied in beforeEach so the probes report an empty
    // stdout (falling back to workDir, matching pre-async behavior) and never
    // hang the review; individual tests override it with mockImplementation.
    execFile: vi.fn(actual.execFile),
  };
});

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    promises: {
      // Default to the REAL implementation. It used to be a bare `vi.fn()`
      // returning undefined, so every engine read failed — and because a failed
      // secret scan is now fail-closed, that mock turned into a wall of spurious
      // "unscanned file" criticals. Tests needing specific content or a
      // specific error install their own implementation below.
      readFile: vi.fn(actual.promises.readFile),
      // The secret scan opens a handle and reads a bounded window instead of
      // calling readFile, so an oversized file is never fully resident before
      // the cap applies. Same reasoning as readFile above: default to the real
      // implementation, or every scanned file raises an "unreadable" critical.
      open: vi.fn(actual.promises.open),
      unlink: vi.fn(),
      appendFile: vi.fn(),
      // The async codebase-index walk uses the real async directory listing.
      readdir: actual.promises.readdir,
      stat: actual.promises.stat,
      mkdir: actual.promises.mkdir,
    },
  };
});

import * as fs from 'fs';
import { ReviewEngine, expectedReviewOpenCodeCalls } from '../src/engine.js';
import { getGitStatus } from '../src/opencode.js';
import { Logger } from '../src/utils/logger.js';
import { makeStagedWorkDir } from './helpers/mock-factories.js';

function makePRContext(overrides: Partial<PRContext> = {}): PRContext {
  return {
    number: 42,
    title: 'Test PR',
    body: 'Test body',
    headRef: 'feature',
    headSha: 'abc123',
    baseRef: 'main',
    author: 'test-user',
    labels: [],
    changedFiles: [
      { path: 'src/test.ts', status: 'modified', additions: 10, deletions: 2, patch: 'diff' },
    ],
    ...overrides,
  };
}

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    ...DEFAULT_CONFIG,
    timeoutMinutes: 10,
    // The single-process subagent path is now the default; pin the legacy
    // path here so the existing assertions keep testing it explicitly.
    multiAgent: { ...DEFAULT_CONFIG.multiAgent, enabled: false },
    ...overrides,
    review: {
      ...DEFAULT_CONFIG.review,
      enableReachability: false,
      ...((overrides.review || {}) as Record<string, unknown>),
    },
  };
}

/**
 * Compare a produced result against an expected payload while tolerating the
 * fields the engine now owns. The trust block is an addition, not a change of
 * behaviour, so equality is asserted over the substantive payload and the
 * block is asserted separately — a blanket `toEqual` would fail on a field
 * that is supposed to be there and say nothing about the findings.
 */
function expectPayload(actual: ReviewResult, expected: ReviewResult): void {
  // `trust` and the per-finding anchor fields are engine-owned additions, not
  // changes in behaviour. They are asserted separately (see the "trust block"
  // describe) so a blanket equality here would fail on fields that are supposed
  // to be present and say nothing about the findings themselves.
  const strip = (r: ReviewResult) => ({
    ...r,
    trust: undefined,
    issues: r.issues.map((i) => ({ ...i, anchorSha: undefined, anchorText: undefined })),
  });
  expect(strip(actual)).toEqual(strip(expected));
}

describe('ReviewEngine', () => {
  describe('expectedReviewOpenCodeCalls', () => {
    it('runs one pass for a single batch', () => {
      expect(expectedReviewOpenCodeCalls(1)).toBe(1);
      expect(expectedReviewOpenCodeCalls(0)).toBe(1);
    });

    it('runs one pass per batch plus synthesis on the legacy path', () => {
      expect(expectedReviewOpenCodeCalls(2)).toBe(3);
      expect(expectedReviewOpenCodeCalls(9)).toBe(10);
    });

    it('always runs exactly one pass under single-process dispatch', () => {
      expect(expectedReviewOpenCodeCalls(1, true)).toBe(1);
      expect(expectedReviewOpenCodeCalls(2, true)).toBe(1);
      expect(expectedReviewOpenCodeCalls(9, true)).toBe(1);
    });
  });

  let engine: ReviewEngine;

  let mockAdapter: ReturnType<typeof createMockAdapter>;

  beforeEach(() => {
    vi.resetAllMocks();
    mcpState.imports = 0;
    mcpState.failImport = false;
    // Default git probe behavior for the codebase-index path: report empty
    // stdout so resolveCodebaseRoot falls back to the working directory (the
    // pre-async behavior) and the cache key stays the bare headSha.
    vi.mocked(cp.execFile).mockImplementation((_cmd, _args, _opts, cb) => {
      const callback = cb as (err: Error | null, stdout?: string) => void;
      callback(null, '');
    });
    // Deterministic SCA defaults to no findings unless a test overrides it.
    mockRunSCAScan.mockResolvedValue([]);
    mockAdapter = createMockAdapter();
    engine = new ReviewEngine(makeConfig(), mockAdapter);
  });

  // These pin the real engine wiring for the per-stage `--variant` inputs.
  /**
   * Run a review against a throwaway working directory that contains a staged copy
   * of `pr`'s changed files, then remove it.
   *
   * The deterministic secret scan reads each changed file from disk and is FAIL
   * CLOSED on a read failure: an unreadable file becomes a counted critical
   * "unscanned" issue rather than a silent clean pass. These suites never staged
   * their PR files, so without this every assertion about issue COUNTS was
   * really asserting the unscanned-file finding. Passing an explicit
   * `workingDirectory` (rather than chdir-ing) leaves the process working
   * directory — which other tests in these suites depend on — untouched.
   */
  async function reviewStaged(eng: ReviewEngine, pr: PRContext): Promise<ReviewResult> {
    const dir = makeStagedWorkDir(pr);
    try {
      return await eng.reviewPR(pr, { workingDirectory: dir });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  //
  // tests/variant.test.ts covers the pure resolver, but it cannot catch a
  // regression in *which config field* the engine reads. If `resolveVariant`
  // returned `this.config.fixVariant` for every stage, every helper test would
  // still pass and the per-stage inputs would be silently dead.
  describe('per-stage variant wiring', () => {
    const pr = makePRContext();

    // runOpenCode(prompt, options) -- the variant travels in the options arg.
    const variantFor = (callIndex = 0): unknown => {
      const call = vi.mocked(mockRunOpenCode).mock.calls[callIndex];
      return (call?.[1] as { opencodeVariant?: string } | undefined)?.opencodeVariant;
    };

    beforeEach(() => {
      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 10,
        tokensUsed: 1,
      });
    });

    it('uses reviewVariant for the review stage', async () => {
      const eng = new ReviewEngine(
        makeConfig({
          opencodeVariant: 'global',
          reviewVariant: 'per-review',
          fixVariant: 'per-fix',
          auditVariant: 'per-audit',
        }),
        mockAdapter,
      );
      await eng.reviewPR(pr);
      expect(variantFor()).toBe('per-review');
    });

    it('falls back to the global variant when the review stage sets none', async () => {
      const eng = new ReviewEngine(
        makeConfig({ opencodeVariant: 'global', fixVariant: 'per-fix' }),
        mockAdapter,
      );
      await eng.reviewPR(pr);
      expect(variantFor()).toBe('global');
    });

    it('never routes fixVariant or auditVariant into the review stage', async () => {
      const eng = new ReviewEngine(
        makeConfig({ fixVariant: 'per-fix', auditVariant: 'per-audit' }),
        mockAdapter,
      );
      await eng.reviewPR(pr);
      const used = variantFor();
      expect(used).not.toBe('per-fix');
      expect(used).not.toBe('per-audit');
    });
  });

  describe('reviewPR()', () => {
    const pr = makePRContext();

    it('returns review result on success', async () => {
      const engWithMCP = new ReviewEngine(
        makeConfig({
          enableMCP: true,
          mcpServers: [{ name: 'context7', type: 'local', command: ['node', 'server.js'] }],
        }),
        mockAdapter,
      );
      mockMCPConnect.mockResolvedValue(undefined);
      mockMCPGetLibraryDocs.mockResolvedValue('docs content');
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 500,
      });

      const expectedResult: ReviewResult = {
        summary: 'Good PR',
        verdict: { ready: true, reasoning: 'Looks good', autoFixable: false, confidence: 'high' },
        strengths: [{ type: 'strength', file: 'src/test.ts', line: 1, message: 'Nice' }],
        issues: [],
        stats: { total: 0, critical: 0, important: 0, minor: 0 },
        rawLines: [],
        failedLines: 0,
      };
      mockParseJsonlFile.mockResolvedValue(expectedResult);

      const result = await reviewStaged(engWithMCP, pr);

      expect(result.trust).toBeDefined();
      expect(result.trust?.headSha).toBe(pr.headSha);
      expect(mockMCPConnect).toHaveBeenCalled();
      expect(mockRunOpenCode).toHaveBeenCalledWith(
        'review prompt',
        expect.objectContaining({ model: DEFAULT_CONFIG.reviewModel, timeoutMinutes: 10 }),
      );
      expectPayload(result, expectedResult);
    });

    it('returns empty result when runOpenCode fails', async () => {
      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({
        success: false,
        output: '',
        durationMs: 500,
        tokensUsed: 0,
      });

      const result = await engine.reviewPR(pr);

      expect(result.verdict.reasoning).toBe('Review execution failed');
      expect(result.verdict.ready).toBe(false);
    });

    it('returns empty result when parseJsonlFile fails', async () => {
      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 500,
      });
      mockParseJsonlFile.mockRejectedValue(new Error('Parse error'));

      const result = await engine.reviewPR(pr);

      expect(result.verdict.reasoning).toBe('Failed to parse review output');
      expect(result.verdict.ready).toBe(false);
    });

    it('handles MCP connection failure gracefully', async () => {
      mockMCPConnect.mockRejectedValue(new Error('MCP failed'));
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 500,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const result = await engine.reviewPR(pr);

      expect(result.verdict).toBeDefined();
      expect(result.summary).toBeDefined();
    });

    it('merges SCA findings into a clean review result and blocks the verdict', async () => {
      const scaIssue: ReviewIssue = {
        type: 'issue',
        severity: 'critical',
        file: 'package-lock.json',
        line: 5,
        message: 'Known vulnerability CVE-2021-23337 affects lodash@4.17.20.',
        suggestion: 'Upgrade lodash to 4.17.21.',
        inline: true,
        confidence: 'high',
        category: 'security',
      };
      mockMCPConnect.mockResolvedValue(undefined);
      mockRunSCAScan.mockResolvedValue([scaIssue]);
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 500,
      });
      mockParseJsonlFile.mockResolvedValue({
        summary: 'Clean PR',
        verdict: { ready: true, reasoning: 'No issues', autoFixable: false, confidence: 'high' },
        strengths: [],
        issues: [],
        stats: { total: 0, critical: 0, important: 0, minor: 0 },
        rawLines: [],
        failedLines: 0,
      });

      const result = await reviewStaged(engine, pr);

      expect(mockRunSCAScan).toHaveBeenCalledWith(
        pr.changedFiles,
        expect.any(String),
        expect.objectContaining({ enabled: true, deadlineMs: expect.any(Number) }),
        expect.anything(),
      );
      // The SCA finding survives verifyReviewResult and is merged with the
      // recomputed stats, forcing verdict.ready to false.
      // Matched on substance: the engine now stamps every published finding
      // with the commit it was computed against, so a whole-object comparison
      // against the pre-stamp literal would fail on a field that is correct.
      expect(result.issues).toContainEqual(expect.objectContaining({ ...scaIssue }));
      expect(result.issues.find((i) => i.file === 'package-lock.json')?.anchorSha).toBe(pr.headSha);
      expect(result.stats.total).toBe(1);
      expect(result.stats.critical).toBe(1);
      expect(result.verdict.ready).toBe(false);
    });

    it('leaves a clean result untouched when SCA finds nothing', async () => {
      mockMCPConnect.mockResolvedValue(undefined);
      mockRunSCAScan.mockResolvedValue([]);
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 500,
      });
      mockParseJsonlFile.mockResolvedValue({
        summary: 'Clean PR',
        verdict: { ready: true, reasoning: 'No issues', autoFixable: false, confidence: 'high' },
        strengths: [],
        issues: [],
        stats: { total: 0, critical: 0, important: 0, minor: 0 },
        rawLines: [],
        failedLines: 0,
      });

      const result = await reviewStaged(engine, pr);

      expect(mockRunSCAScan).toHaveBeenCalled();
      expect(result.verdict.ready).toBe(true);
      expect(result.issues).toEqual([]);
      expect(result.stats).toEqual({ total: 0, critical: 0, important: 0, minor: 0 });
    });

    it('handles learning store failure gracefully', async () => {
      const learningStore = {
        getRelevantLessons: vi.fn().mockRejectedValue(new Error('DB error')),
        close: vi.fn(),
      };
      const eng = new ReviewEngine(makeConfig(), mockAdapter, learningStore as never);
      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const result = await eng.reviewPR(pr);
      expect(result.verdict).toBeDefined();
      expect(result.issues).toBeDefined();
    });

    it('uses cached lessons within TTL', async () => {
      const learningStore = {
        getRelevantLessons: vi.fn().mockResolvedValue(['lesson 1']),
        close: vi.fn(),
      };
      const eng = new ReviewEngine(
        makeConfig({ enableMCP: false, mcpServers: [] }),
        mockAdapter,
        learningStore as never,
      );
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(pr);
      await eng.reviewPR(pr);

      expect(learningStore.getRelevantLessons).toHaveBeenCalledTimes(1);
    });

    it('skips MCP when enableMCP is false', async () => {
      const eng = new ReviewEngine(makeConfig({ enableMCP: false, mcpServers: [] }), mockAdapter);
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(pr);

      expect(mockMCPConnect).not.toHaveBeenCalled();
    });

    it('does not load the MCP client when enableMCP is false even with servers configured', async () => {
      const eng = new ReviewEngine(
        makeConfig({
          enableMCP: false,
          mcpServers: [{ name: 'context7', type: 'local', command: ['node', 'server.js'] }],
        }),
        mockAdapter,
      );
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(makePRContext({ number: 7001 }));

      expect(mcpState.imports).toBe(0);
      expect(mockMCPManagerCtor).not.toHaveBeenCalled();
      expect(mockMCPConnect).not.toHaveBeenCalled();
    });

    it('lazily loads and constructs the MCP manager once across reviews', async () => {
      const eng = new ReviewEngine(
        makeConfig({
          enableMCP: true,
          mcpServers: [{ name: 'context7', type: 'local', command: ['node', 'server.js'] }],
        }),
        mockAdapter,
      );
      mockMCPConnect.mockResolvedValue(undefined);
      mockMCPGetLibraryDocs.mockResolvedValue('');
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(makePRContext({ number: 7002 }));
      expect(mcpState.imports).toBe(1);
      expect(mockMCPManagerCtor).toHaveBeenCalledTimes(1);

      await eng.reviewPR(makePRContext({ number: 7003 }));
      expect(mcpState.imports).toBe(1);
      expect(mockMCPManagerCtor).toHaveBeenCalledTimes(1);
    });

    it('does not load the MCP client when enableMCP is true but mcpServers is empty', async () => {
      const eng = new ReviewEngine(makeConfig({ enableMCP: true, mcpServers: [] }), mockAdapter);
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(makePRContext({ number: 7004 }));

      expect(mcpState.imports).toBe(0);
      expect(mockMCPManagerCtor).not.toHaveBeenCalled();
      expect(mockMCPConnect).not.toHaveBeenCalled();
    });

    it('warns and continues the review when the lazy MCP import fails', async () => {
      mcpState.failImport = true;
      const warnSpy = vi.spyOn(Logger.prototype, 'warn');
      const eng = new ReviewEngine(
        makeConfig({
          enableMCP: true,
          mcpServers: [{ name: 'context7', type: 'local', command: ['node', 'server.js'] }],
        }),
        mockAdapter,
      );
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const result = await eng.reviewPR(makePRContext({ number: 7005 }));

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('MCP client unavailable'));
      expect(mockMCPConnect).not.toHaveBeenCalled();
      expect(result.verdict).toBeDefined();
    });

    it('does not fetch library docs when no libraries detected', async () => {
      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await engine.reviewPR(
        makePRContext({
          changedFiles: [{ path: 'package.json', status: 'modified', additions: 1, deletions: 0 }],
        }),
      );

      expect(mockMCPGetLibraryDocs).not.toHaveBeenCalled();
    });

    describe('concurrent batch processing', () => {
      const batchPr = makePRContext({
        changedFiles: [
          { path: 'src/a.ts', status: 'modified', additions: 10, deletions: 0 },
          { path: 'src/b.ts', status: 'modified', additions: 10, deletions: 0 },
          { path: 'src/c.ts', status: 'modified', additions: 10, deletions: 0 },
          { path: 'src/d.ts', status: 'modified', additions: 10, deletions: 0 },
        ],
      });

      function makeBatchResult(prefix: string): ReviewResult {
        return {
          summary: `Batch ${prefix} summary`,
          verdict: {
            ready: false,
            reasoning: 'issues found',
            autoFixable: false,
            confidence: 'medium',
          },
          strengths: [{ type: 'strength', file: `${prefix}.ts`, line: 1, message: 'Nice' }],
          issues: [
            {
              type: 'issue',
              severity: 'critical',
              file: `${prefix}.ts`,
              line: 5,
              message: `Issue in ${prefix}`,
              category: 'general',
            },
          ],
          stats: { total: 1, critical: 1, important: 0, minor: 0 },
          rawLines: [
            `{"type":"summary","text":"Batch ${prefix} summary"}`,
            `{"type":"issue","severity":"critical","file":"${prefix}.ts","line":5,"message":"Issue in ${prefix}"}`,
          ],
          failedLines: 1,
        };
      }

      it('splits files into batches and runs concurrent reviews', async () => {
        mockMCPConnect.mockResolvedValue(undefined);
        mockRunOpenCode.mockResolvedValue({
          success: true,
          output: '',
          durationMs: 1000,
          tokensUsed: 100,
        });
        mockParseJsonlFile
          .mockResolvedValueOnce(makeBatchResult('batch0'))
          .mockResolvedValueOnce(makeBatchResult('batch1'))
          .mockResolvedValueOnce(makeBatchResult('final'));

        const result = await reviewStaged(engine, batchPr);

        expect(mockRunOpenCode).toHaveBeenCalledTimes(3);
        expect(mockBuildSynthesisPrompt).toHaveBeenCalledOnce();
        expectPayload(result, makeBatchResult('final'));
      });

      it('returns merged fallback when synthesis fails', async () => {
        mockMCPConnect.mockResolvedValue(undefined);
        mockRunOpenCode
          .mockResolvedValueOnce({ success: true, output: '', durationMs: 1000 })
          .mockResolvedValueOnce({ success: true, output: '', durationMs: 1000 })
          .mockResolvedValueOnce({ success: false, output: '', durationMs: 500 });

        mockParseJsonlFile
          .mockResolvedValueOnce(makeBatchResult('batch0'))
          .mockResolvedValueOnce(makeBatchResult('batch1'));

        const result = await reviewStaged(engine, batchPr);

        expect(mockRunOpenCode).toHaveBeenCalledTimes(3);
        expect(result.verdict.reasoning).toBe('Synthesis failed, using merged batch results');
        expect(result.issues).toHaveLength(2);
        expect(result.stats.total).toBe(2);
      });

      it('returns merged fallback when synthesis output parse fails', async () => {
        mockMCPConnect.mockResolvedValue(undefined);
        mockRunOpenCode
          .mockResolvedValueOnce({ success: true, output: '', durationMs: 1000 })
          .mockResolvedValueOnce({ success: true, output: '', durationMs: 1000 })
          .mockResolvedValueOnce({ success: true, output: '', durationMs: 1000 });

        mockParseJsonlFile
          .mockResolvedValueOnce(makeBatchResult('batch0'))
          .mockResolvedValueOnce(makeBatchResult('batch1'))
          .mockRejectedValueOnce(new Error('Parse error'));

        const result = await reviewStaged(engine, batchPr);

        expect(result.verdict.reasoning).toBe(
          'Synthesis output parse failed, using merged batch results',
        );
        expect(result.issues).toHaveLength(2);
      });

      it('handles individual batch failures gracefully', async () => {
        mockMCPConnect.mockResolvedValue(undefined);
        mockRunOpenCode
          .mockResolvedValueOnce({ success: true, output: '', durationMs: 1000 })
          .mockResolvedValueOnce({ success: false, output: '', durationMs: 500 })
          .mockResolvedValueOnce({ success: true, output: '', durationMs: 1000 });

        mockParseJsonlFile
          .mockResolvedValueOnce(makeBatchResult('batch0'))
          .mockResolvedValueOnce(makeBatchResult('final'));

        const result = await reviewStaged(engine, batchPr);

        expect(result.issues).toHaveLength(1);
        expect(result.stats.total).toBe(1);
      });

      it('does not report ready:true when every batch and synthesis fail', async () => {
        mockMCPConnect.mockResolvedValue(undefined);
        // Every batch AND the synthesis pass fail.
        mockRunOpenCode.mockResolvedValue({
          success: false,
          output: '',
          durationMs: 500,
          tokensUsed: 0,
        });

        const result = await engine.reviewPR(batchPr);

        expect(result.verdict.ready).toBe(false);
        expect(result.verdict.reasoning).toBe('All review batches failed');
        expect(result.summary).toContain('batches failed');
      });
    });

    describe('duplicate review deduplication', () => {
      const dedupPr = makePRContext({ number: 900, headSha: 'dedup-hash' });

      function makeRepoEngine(repo = 'owner/repo'): ReviewEngine {
        return new ReviewEngine(makeConfig(), mockAdapter, undefined, undefined, repo);
      }

      beforeEach(() => {
        mockMCPConnect.mockResolvedValue(undefined);
        mockRunOpenCode.mockResolvedValue({
          success: true,
          output: '',
          durationMs: 1000,
          tokensUsed: 500,
        });
        mockParseJsonlFile.mockResolvedValue(mockEmptyResult());
        ReviewEngine.resetReviewDedup();
      });

      it('shares a single in-flight pipeline across concurrent duplicate reviews', async () => {
        const eng = makeRepoEngine();
        const [first, second] = await Promise.all([eng.reviewPR(dedupPr), eng.reviewPR(dedupPr)]);

        expect(mockRunOpenCode).toHaveBeenCalledTimes(1);
        // The first caller owns the pipeline; the joining caller shares the same
        // computed result but is marked `skipped` so it does not re-post.
        expect(first.skipped).toBeUndefined();
        expect(second.skipped).toBe(true);
        expect(second.issues).toEqual(first.issues);
      });

      it('skips a repeated review for the same PR and headSha within the TTL window', async () => {
        const eng = makeRepoEngine();
        await eng.reviewPR(dedupPr);
        const second = await eng.reviewPR(dedupPr);

        expect(mockRunOpenCode).toHaveBeenCalledTimes(1);
        expect(second.summary).toBe('');
        expect(second.issues).toHaveLength(0);
        expect(second.skipped).toBe(true);
      });

      it('does not deduplicate when no real repo context is set', async () => {
        const eng = new ReviewEngine(makeConfig(), mockAdapter);
        await eng.reviewPR(makePRContext({ number: 901 }));
        await eng.reviewPR(makePRContext({ number: 901 }));

        expect(mockRunOpenCode).toHaveBeenCalledTimes(2);
      });

      it('does not deduplicate when the repo is an empty string', async () => {
        const eng = makeRepoEngine('');
        await eng.reviewPR(makePRContext({ number: 903 }));
        await eng.reviewPR(makePRContext({ number: 903 }));

        expect(mockRunOpenCode).toHaveBeenCalledTimes(2);
      });

      it('runs a new review when the headSha changes', async () => {
        const eng = makeRepoEngine();
        await eng.reviewPR(makePRContext({ number: 902, headSha: 'sha-v1' }));
        await eng.reviewPR(makePRContext({ number: 902, headSha: 'sha-v2' }));

        expect(mockRunOpenCode).toHaveBeenCalledTimes(2);
      });

      it('bypasses the reviewed cache when forceReview is set (autofix re-review)', async () => {
        const eng = makeRepoEngine();
        await reviewStaged(eng, dedupPr);
        // The positional overload is kept deliberately — this test pins the
        // positional wiring — so `workingDirectory` (7th parameter) is filled
        // with a staged tree rather than switching to the options object.
        const stagedDir = makeStagedWorkDir(dedupPr);
        const forced = await eng.reviewPR(
          dedupPr,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          stagedDir,
          undefined,
          undefined,
          undefined,
          { forceReview: true },
        );
        fs.rmSync(stagedDir, { recursive: true, force: true });

        expect(mockRunOpenCode).toHaveBeenCalledTimes(2);
        expect(forced.summary).toBe('');
        expect(forced.issues).toHaveLength(0);
      });

      it('does not cache a failed pipeline as reviewed (retry re-runs the review)', async () => {
        const eng = makeRepoEngine();
        mockRunOpenCode.mockResolvedValue({
          success: false,
          output: '',
          durationMs: 500,
          tokensUsed: 0,
        });
        const first = await eng.reviewPR(dedupPr);
        expect(first.verdict.reasoning).toBe('Review execution failed');

        const second = await eng.reviewPR(dedupPr);
        expect(mockRunOpenCode).toHaveBeenCalledTimes(2);
        expect(second.verdict.reasoning).toBe('Review execution failed');
      });

      it('does not cache a parse-failure pipeline as reviewed (retry re-runs the review)', async () => {
        const eng = makeRepoEngine();
        mockRunOpenCode.mockResolvedValueOnce({
          success: true,
          output: '',
          durationMs: 1000,
          tokensUsed: 500,
        });
        mockParseJsonlFile.mockRejectedValueOnce(new Error('Parse error'));
        const first = await eng.reviewPR(dedupPr);
        expect(first.verdict.reasoning).toBe('Failed to parse review output');

        await eng.reviewPR(dedupPr);
        expect(mockRunOpenCode).toHaveBeenCalledTimes(2);
      });

      it('does not cache an all-batches-failed review (retry re-runs the pipeline)', async () => {
        const eng = makeRepoEngine();
        const multiFilePr = makePRContext({
          number: 904,
          headSha: 'multi-batch-hash',
          changedFiles: [
            { path: 'src/a.ts', status: 'modified', additions: 10, deletions: 0 },
            { path: 'src/b.ts', status: 'modified', additions: 10, deletions: 0 },
            { path: 'src/c.ts', status: 'modified', additions: 10, deletions: 0 },
            { path: 'src/d.ts', status: 'modified', additions: 10, deletions: 0 },
          ],
        });
        mockRunOpenCode.mockResolvedValue({
          success: false,
          output: '',
          durationMs: 500,
          tokensUsed: 0,
        });
        const first = await eng.reviewPR(multiFilePr);
        expect(first.verdict.reasoning).toBe('All review batches failed');

        await eng.reviewPR(multiFilePr);
        // Second run re-runs the pipeline (the failure must NOT be cached).
        expect(mockRunOpenCode.mock.calls.length).toBeGreaterThanOrEqual(4);
      });

      it('does not leak an unhandled rejection when the review pipeline rejects', async () => {
        const eng = makeRepoEngine();
        // Force the pipeline to reject outright (a genuine throw, not a
        // fallback emptyResult) so the in-flight entry's cleanup path is hit.
        mockRunOpenCode.mockRejectedValue(new Error('boom'));

        const unhandled: unknown[] = [];
        const listener = (reason: unknown): void => {
          unhandled.push(reason);
        };
        process.on('unhandledRejection', listener);
        try {
          await expect(eng.reviewPR(dedupPr)).rejects.toThrow('boom');
        } finally {
          process.off('unhandledRejection', listener);
        }

        // Allow the microtask queue to flush any leaked derived promise.
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(unhandled).toHaveLength(0);
      });
    });

    describe('multi-agent review path (single-process subagent dispatch)', () => {
      // Multi-file PR so files.length > batchSize (3) and the review routes
      // through the single-process subagent path instead of the legacy
      // single-batch fast path.
      const agentPr = makePRContext({
        changedFiles: [
          { path: 'src/a.ts', status: 'modified', additions: 10, deletions: 2, patch: 'diff-a' },
          { path: 'src/b.ts', status: 'modified', additions: 10, deletions: 2, patch: 'diff-b' },
          { path: 'src/c.ts', status: 'modified', additions: 10, deletions: 2, patch: 'diff-c' },
          { path: 'src/d.ts', status: 'modified', additions: 10, deletions: 2, patch: 'diff-d' },
        ],
      });

      function makeMultiAgentEngine(signal?: AbortSignal): ReviewEngine {
        return new ReviewEngine(
          makeConfig({
            multiAgent: {
              enabled: true,
              agents: {
                security: { enabled: true },
                performance: { enabled: false },
                quality: { enabled: false },
                logic: { enabled: false },
              },
              synthesis: { enabled: false },
            },
          }),
          mockAdapter,
          undefined,
          undefined,
          undefined,
          undefined,
          signal,
        );
      }

      it('runs a single opencode process with subagents injected, then parses the consolidated output', async () => {
        const eng = makeMultiAgentEngine();
        let capturedSubagents: unknown;
        mockRunOpenCode.mockImplementation(async (_p: string, opts?: { subagents?: unknown }) => {
          capturedSubagents = opts?.subagents;
          return { success: true, output: '', durationMs: 500, tokensUsed: 10 };
        });
        mockParseJsonlFile.mockResolvedValue({
          ...mockEmptyResult(),
          summary: 'consolidated',
          issues: [
            {
              type: 'issue',
              severity: 'critical',
              file: 'src/test.ts',
              line: 42,
              message: 'SQL injection',
              agent: 'security',
              category: 'security',
            },
          ],
        });

        const result = await reviewStaged(eng, agentPr);

        // One process for the whole multi-agent review (no per-category spawns,
        // no separate synthesis pass).
        expect(mockRunOpenCode).toHaveBeenCalledTimes(1);
        // The injected subagents include the active category as a read-only
        // subagent definition keyed by its agent name.
        expect(capturedSubagents).toBeDefined();
        const subagents = capturedSubagents as Record<string, Record<string, unknown>>;
        expect(subagents['security-reviewer']).toBeDefined();
        expect(subagents['security-reviewer'].mode).toBe('subagent');
        expect(subagents['security-reviewer'].permission).toEqual({
          edit: 'deny',
          bash: 'deny',
        });
        expect(result.issues).toHaveLength(1);
        expect(result.issues[0].agent).toBe('security');
      });

      it('emits a single streaming batch completion for the orchestrator run', async () => {
        const eng = makeMultiAgentEngine();
        mockRunOpenCode.mockResolvedValue({
          success: true,
          output: '',
          durationMs: 500,
          tokensUsed: 10,
        });
        mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

        const batches: number[] = [];
        await eng.reviewPR(
          agentPr,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          async (batchIndex, totalBatches) => {
            batches.push(batchIndex);
            expect(totalBatches).toBe(1);
          },
        );

        expect(batches).toHaveLength(1);
        expect(batches[0]).toBe(0);
      });

      it('reports a failed orchestrator run as not ready', async () => {
        const eng = makeMultiAgentEngine();
        mockRunOpenCode.mockResolvedValue({
          success: false,
          output: '',
          durationMs: 500,
          tokensUsed: 10,
        });
        mockParseJsonlFile.mockRejectedValue(new Error('no output'));

        const result = await eng.reviewPR(agentPr);

        expect(mockRunOpenCode).toHaveBeenCalledTimes(1);
        expect(result.verdict.ready).toBe(false);
        expect(result.verdict.reasoning).toBe('All review agents failed');
        expect(result.failedAgents).toBe(1);
        // The failed-run summary must not claim "No issues found".
        expect(result.summary).toContain('could not be completed');
      });

      it('does not salvage partial output after a terminal timeout', async () => {
        const eng = makeMultiAgentEngine();
        mockRunOpenCode.mockResolvedValue({
          success: false,
          output: 'partial output',
          durationMs: 500,
          tokensUsed: 10,
          terminationKind: 'timeout',
        });
        mockParseJsonlFile.mockResolvedValue({
          ...mockEmptyResult(),
          summary: 'partial review',
          issues: [
            {
              type: 'issue',
              severity: 'critical',
              file: 'src/test.ts',
              line: 42,
              message: 'partial finding',
              agent: 'security',
              category: 'security',
            },
          ],
        });

        const result = await reviewStaged(eng, agentPr);

        expect(mockRunOpenCode).toHaveBeenCalledTimes(1);
        expect(result.verdict.ready).toBe(false);
        expect(result.verdict.reasoning).toBe('All review agents failed');
        expect(result.issues).toHaveLength(0);
      });

      it('rejects an aborted orchestrator run without salvaging partial output', async () => {
        const controller = new AbortController();
        const eng = makeMultiAgentEngine(controller.signal);
        mockRunOpenCode.mockImplementation(async () => {
          controller.abort(new DOMException('cancelled', 'AbortError'));
          throw new DOMException('cancelled', 'AbortError');
        });

        await expect(eng.reviewPR(agentPr)).rejects.toThrow('cancelled');
        expect(mockRunOpenCode).toHaveBeenCalledTimes(1);
        expect(mockParseJsonlFile).not.toHaveBeenCalled();
      });

      it('degrades to a failed verdict when the consolidated output cannot be parsed', async () => {
        const eng = makeMultiAgentEngine();
        mockRunOpenCode.mockResolvedValue({
          success: true,
          output: '',
          durationMs: 500,
          tokensUsed: 10,
        });
        mockParseJsonlFile.mockRejectedValue(new Error('bad jsonl'));

        const result = await eng.reviewPR(agentPr);

        expect(result.verdict.ready).toBe(false);
        expect(result.verdict.reasoning).toBe('Review output could not be parsed');
        expect(result.failedAgents).toBe(1);
        // The parse-failure summary must not claim "No issues found".
        expect(result.summary).toContain('could not be completed');
      });

      it('reports no issues when the orchestrator produces a clean verdict', async () => {
        const eng = makeMultiAgentEngine();
        mockRunOpenCode.mockResolvedValue({
          success: true,
          output: '',
          durationMs: 500,
          tokensUsed: 10,
        });
        mockParseJsonlFile.mockResolvedValue({
          ...mockEmptyResult(),
          summary: 'No issues found',
          verdict: {
            ready: true,
            reasoning: 'No issues found',
            autoFixable: false,
            confidence: 'high',
          },
          // Clean verdict from a MULTI-AGENT run: the specialists still
          // reported status, they simply found nothing.
          rawLines: ['{"type":"agent_status","agent":"security","status":"ok"}'],
        });

        const result = await reviewStaged(eng, agentPr);

        expect(result.issues).toHaveLength(0);
        expect(result.summary).toBe('No issues found');
        expect(result.verdict.reasoning).toBe('No issues found');
        expect(result.verdict.ready).toBe(true);
      });

      it('forwards custom promptFile and promptExtra into the orchestrator prompt', async () => {
        const customFile = path.join(process.cwd(), `.tmp-agent-engine-${Date.now()}.md`);
        fs.writeFileSync(customFile, 'CUSTOM_ENGINE_AGENT_PROMPT');
        let capturedPrompt = '';
        try {
          const eng = makeMultiAgentEngine();
          mockRunOpenCode.mockImplementation(async (p: string) => {
            capturedPrompt = p;
            return { success: true, output: '', durationMs: 500, tokensUsed: 10 };
          });
          mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

          await eng.reviewPR(agentPr, 0, path.basename(customFile), 'EXTRA_AGENT_INSTRUCTIONS');

          expect(capturedPrompt.startsWith('CUSTOM_ENGINE_AGENT_PROMPT')).toBe(true);
          expect(capturedPrompt).toContain('EXTRA_AGENT_INSTRUCTIONS');
        } finally {
          fs.unlinkSync(customFile);
        }
      });

      it('continues past a thrown runOpenCode and reports the all-failed run as not ready', async () => {
        const eng = makeMultiAgentEngine();
        mockRunOpenCode.mockRejectedValue(new Error('model outage'));
        mockParseJsonlFile.mockRejectedValue(new Error('no output'));

        const result = await eng.reviewPR(agentPr);

        // Thrown orchestrator failures retry (withRetry default: 3 attempts)
        // before degrading to total all-fail.
        expect(mockRunOpenCode).toHaveBeenCalledTimes(3);
        expect(result.verdict.ready).toBe(false);
        expect(result.verdict.reasoning).toBe('All review agents failed');
        expect(result.failedAgents).toBe(1);
      }, 20000);

      it('uses the reviewModel for the orchestrator run', async () => {
        const eng = makeMultiAgentEngine();
        let capturedModel = '';
        mockRunOpenCode.mockImplementation(async (_p: string, opts?: { model?: string }) => {
          capturedModel = opts?.model ?? '';
          return { success: true, output: '', durationMs: 500, tokensUsed: 10 };
        });
        mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

        await eng.reviewPR(agentPr);

        expect(capturedModel).toBe(DEFAULT_CONFIG.reviewModel);
      });

      it('preserves the orchestrator findings (no linters configured)', async () => {
        const eng = makeMultiAgentEngine();
        const dedupedResult: ReviewResult = {
          ...mockEmptyResult(),
          issues: [
            {
              type: 'issue',
              severity: 'important',
              file: 'src/test.ts',
              line: 42,
              message: 'SQL injection',
              agent: 'security',
            },
          ],
        };
        mockRunOpenCode.mockResolvedValue({
          success: true,
          output: '',
          durationMs: 500,
          tokensUsed: 10,
        });
        mockParseJsonlFile.mockResolvedValue(dedupedResult);
        const result = await reviewStaged(eng, agentPr);

        expect(result.issues).toHaveLength(1);
        expect(result.issues[0].message).toBe('SQL injection');
      });

      it('treats a run with no substantive output as a failed review (dispatch guard)', async () => {
        const eng = makeMultiAgentEngine();
        mockRunOpenCode.mockResolvedValue({
          success: true,
          output: '',
          durationMs: 500,
          tokensUsed: 10,
        });
        // A parseable but completely empty result (no issues, strengths,
        // summary, or verdict reasoning) means the orchestrator likely failed
        // to dispatch the subagents — never report it as a clean review.
        mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

        const result = await eng.reviewPR(agentPr);

        expect(result.verdict.ready).toBe(false);
        expect(result.verdict.reasoning).toBe('All review agents failed');
        expect(result.failedAgents).toBe(1);
        // The failed-review summary must NOT claim "No issues found".
        expect(result.summary).toContain('could not be completed');
      });

      it('does not trip the dispatch guard on a genuinely clean review', async () => {
        const eng = makeMultiAgentEngine();
        mockRunOpenCode.mockResolvedValue({
          success: true,
          output: '',
          durationMs: 500,
          tokensUsed: 10,
        });
        // A real clean result carries verdict reasoning + a summary even with
        // zero issues — the guard must not convert it into a failed review.
        // It also carries an agent_status line, because a genuinely clean
        // MULTI-AGENT run is one whose specialists reported and found nothing.
        // Without that line the run is the silent-fallback shape instead, and
        // the separate test below covers it.
        mockParseJsonlFile.mockResolvedValue({
          ...mockEmptyResult(),
          summary: 'No issues found',
          rawLines: ['{"type":"agent_status","agent":"security","status":"ok"}'],
          verdict: {
            ready: true,
            reasoning: 'No issues found',
            autoFixable: false,
            confidence: 'high',
          },
        });

        const result = await eng.reviewPR(agentPr);

        expect(result.verdict.ready).toBe(true);
        expect(result.verdict.reasoning).toBe('No issues found');
        expect(result.summary).toBe('No issues found');
        // The specialists reported, so no degradation is attached.
        expect(result.summary).not.toContain('Degraded review');
      });

      it('does not trip the dispatch guard when only verdict reasoning is present', async () => {
        const eng = makeMultiAgentEngine();
        mockRunOpenCode.mockResolvedValue({
          success: true,
          output: '',
          durationMs: 500,
          tokensUsed: 10,
        });
        mockParseJsonlFile.mockResolvedValue({
          ...mockEmptyResult(),
          verdict: {
            ready: false,
            reasoning: 'One minor concern found',
            autoFixable: false,
            confidence: 'low',
          },
          // A clean multi-agent run still has specialists reporting status.
          rawLines: ['{"type":"agent_status","agent":"security","status":"ok"}'],
        });

        const result = await eng.reviewPR(agentPr);

        expect(result.verdict.reasoning).toBe('One minor concern found');
        expect(result.verdict.ready).toBe(false);
      });

      it('forwards open human-thread context into the orchestrator prompt', async () => {
        const eng = makeMultiAgentEngine();
        vi.mocked(mockAdapter.getOpenHumanThreads).mockResolvedValue(
          '## Open Review Threads (Unresolved)\n\n### Thread on `src/test.ts:1`\nAlready fixed in a later commit.',
        );
        let capturedPrompt = '';
        mockRunOpenCode.mockImplementation(async (p: string) => {
          capturedPrompt = p;
          return { success: true, output: '', durationMs: 500, tokensUsed: 10 };
        });
        mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

        await eng.reviewPR(agentPr);

        expect(capturedPrompt).toContain('## Open Review Threads (Unresolved)');
        expect(capturedPrompt).toContain('Already fixed in a later commit.');
      });
    });

    describe('single-process subagent review is the default (multiAgent.enabled defaults to true)', () => {
      // Multi-file PR so files.length > batchSize (3) and the review routes
      // through the single-process subagent path instead of the legacy
      // single-batch fast path.
      const multiFilePr = makePRContext({
        changedFiles: [
          { path: 'src/a.ts', status: 'modified', additions: 10, deletions: 2, patch: 'diff-a' },
          { path: 'src/b.ts', status: 'modified', additions: 10, deletions: 2, patch: 'diff-b' },
          { path: 'src/c.ts', status: 'modified', additions: 10, deletions: 2, patch: 'diff-c' },
          { path: 'src/d.ts', status: 'modified', additions: 10, deletions: 2, patch: 'diff-d' },
        ],
      });

      function defaultEngine(): ReviewEngine {
        // DEFAULT_CONFIG.multiAgent.enabled is now true; spread it explicitly
        // so the default-on behavior is what is under test.
        return new ReviewEngine(
          makeConfig({ multiAgent: { ...DEFAULT_CONFIG.multiAgent } }),
          mockAdapter,
        );
      }

      it('runs a single opencode process with all category subagents injected by default', async () => {
        const eng = defaultEngine();
        let capturedSubagents: unknown;
        mockRunOpenCode.mockImplementation(async (_p: string, opts?: { subagents?: unknown }) => {
          capturedSubagents = opts?.subagents;
          return { success: true, output: '', durationMs: 500, tokensUsed: 10 };
        });
        mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

        await eng.reviewPR(multiFilePr);

        expect(mockRunOpenCode).toHaveBeenCalledTimes(1);
        const subagents = capturedSubagents as Record<string, Record<string, unknown>>;
        for (const cat of ['security', 'performance', 'quality', 'logic']) {
          expect(subagents[`${cat}-reviewer`]).toBeDefined();
          expect(subagents[`${cat}-reviewer`].mode).toBe('subagent');
        }
      });

      it('keeps the legacy single-batch fast path for small PRs (no subagents)', async () => {
        const eng = defaultEngine();
        let capturedSubagents: unknown;
        mockRunOpenCode.mockImplementation(async (_p: string, opts?: { subagents?: unknown }) => {
          capturedSubagents = opts?.subagents;
          return { success: true, output: '', durationMs: 500, tokensUsed: 10 };
        });
        mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

        await eng.reviewPR(makePRContext()); // 1 file

        expect(mockRunOpenCode).toHaveBeenCalledTimes(1);
        expect(capturedSubagents).toBeUndefined();
      });

      it('stays on the single-process path when the orchestrator context overflows (budgeted)', async () => {
        const bigPatch = 'x'.repeat(15_000);
        const oversizedPr = makePRContext({
          changedFiles: [
            { path: 'src/a.ts', status: 'modified', additions: 200, deletions: 0, patch: bigPatch },
            { path: 'src/b.ts', status: 'modified', additions: 200, deletions: 0, patch: bigPatch },
            { path: 'src/c.ts', status: 'modified', additions: 200, deletions: 0, patch: bigPatch },
            { path: 'src/d.ts', status: 'modified', additions: 200, deletions: 0, patch: bigPatch },
          ],
        });
        const eng = defaultEngine();
        let capturedSubagents: unknown;
        let capturedPrompt = '';
        mockRunOpenCode.mockImplementation(async (p: string, opts?: { subagents?: unknown }) => {
          capturedPrompt = p;
          capturedSubagents = opts?.subagents;
          return { success: true, output: '', durationMs: 500, tokensUsed: 10 };
        });
        mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

        const result = await eng.reviewPR(oversizedPr);

        // Oversized contexts are budgeted in-process: exactly 1 opencode run
        // with subagents injected (no legacy N-process fan-out).
        expect(mockRunOpenCode).toHaveBeenCalledTimes(1);
        expect(capturedSubagents).toBeDefined();
        expect(capturedPrompt.length).toBeGreaterThan(0);
        // A budgeted review never saw the dropped tail: it must degrade to an
        // explicitly partial verdict, never a clean ready:true.
        expect(result.verdict.ready).toBe(false);
        expect(result.verdict.reasoning).toContain('context budgeted');
        expect(result.summary).toContain('findings may be missing');
      });

      it('budgetOrchestratorContext truncates oversized contexts with a marker', async () => {
        const { ReviewEngine, ORCHESTRATOR_BUDGET_MARKER } = await import('../src/engine.js');
        const big = `line1\n${'y'.repeat(50_000)}`;
        const { context, wasBudgeted } = ReviewEngine.budgetOrchestratorContext(big);
        expect(wasBudgeted).toBe(true);
        expect(context.length).toBeLessThanOrEqual(45_000);
        expect(context).toContain(ORCHESTRATOR_BUDGET_MARKER);
        const small = ReviewEngine.budgetOrchestratorContext('tiny');
        expect(small.wasBudgeted).toBe(false);
        expect(small.context).toBe('tiny');
      });

      it('budgetOrchestratorContext preserves policy sections when truncating the diff head', async () => {
        const { ReviewEngine } = await import('../src/engine.js');
        const safety = '## False Positive Suppression Rules\n\n- never flag `intentional-x`';
        const big = `${'diff-line\n'.repeat(20_000)}${safety}`;
        const { context, wasBudgeted } = ReviewEngine.budgetOrchestratorContext(big);
        expect(wasBudgeted).toBe(true);
        expect(context.length).toBeLessThanOrEqual(45_000);
        // Defender-controlled policy survives attacker-controlled diff bloat.
        expect(context).toContain('never flag `intentional-x`');
      });

      it('budgetOrchestratorContext honors degenerate budgets without exceeding them', async () => {
        const { ReviewEngine, ORCHESTRATOR_BUDGET_MARKER } = await import('../src/engine.js');
        const tiny = ReviewEngine.budgetOrchestratorContext('x'.repeat(100), 10);
        expect(tiny.wasBudgeted).toBe(true);
        expect(tiny.context.length).toBeLessThanOrEqual(10);
        expect(ORCHESTRATOR_BUDGET_MARKER.startsWith(tiny.context)).toBe(true);
      });

      it('degrades budgeted reviews to ready:false with a summary warning', async () => {
        const { ReviewEngine } = await import('../src/engine.js');
        const clean = {
          ...mockEmptyResult(),
          summary: 'No issues found',
          verdict: {
            ready: true,
            reasoning: 'No issues found',
            autoFixable: false,
            confidence: 'high' as const,
          },
        };
        const degraded = ReviewEngine.applyBudgetedContextDegradation(clean);
        expect(degraded.verdict.ready).toBe(false);
        expect(degraded.verdict.reasoning).toContain('context budgeted');
        expect(degraded.summary).toContain('findings may be missing');
        // Idempotent: re-applying does not duplicate the warning.
        const twice = ReviewEngine.applyBudgetedContextDegradation(degraded);
        expect(twice.summary).toBe(degraded.summary);
        expect(twice.verdict.reasoning).toBe(degraded.verdict.reasoning);
      });

      it('marks partial batch failure as degraded (not clean)', async () => {
        const { ReviewEngine } = await import('../src/engine.js');
        const clean = {
          ...mockEmptyResult(),
          summary: 'No issues found',
          verdict: {
            ready: true,
            reasoning: 'No issues found',
            autoFixable: false,
            confidence: 'high' as const,
          },
        };
        const degraded = ReviewEngine.applyPartialBatchDegradation(clean, 1, 3);
        expect(degraded.verdict.ready).toBe(false);
        expect(degraded.verdict.reasoning).toContain('Partial review');
        expect(degraded.summary).toContain('findings may be missing');
        expect(degraded.failedBatches).toBe(1);
      });

      it('streams the real parsed result through onBatchComplete (not a placeholder)', async () => {
        const eng = defaultEngine();
        mockRunOpenCode.mockResolvedValue({
          success: true,
          output: '',
          durationMs: 500,
          tokensUsed: 10,
        });
        mockParseJsonlFile.mockResolvedValue({
          ...mockEmptyResult(),
          issues: [
            {
              type: 'issue',
              severity: 'critical',
              file: 'src/a.ts',
              line: 4,
              message: 'boom',
              agent: 'security',
              category: 'security',
            },
          ],
        });

        let streamed: ReviewResult | undefined;
        // Positional overload kept deliberately; `workingDirectory` is the 7th
        // parameter, so the staged tree goes in the 5th `undefined` slot.
        const stagedDir = makeStagedWorkDir(multiFilePr);
        await eng.reviewPR(
          multiFilePr,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          stagedDir,
          undefined,
          undefined,
          async (_i, _t, result) => {
            streamed = result;
          },
        );
        fs.rmSync(stagedDir, { recursive: true, force: true });

        expect(streamed).toBeDefined();
        expect(streamed!.issues).toHaveLength(1);
        expect(streamed!.issues[0].message).toBe('boom');
      });

      it('returns an empty merged result for a zero-file PR without spawning opencode', async () => {
        const eng = defaultEngine();
        mockRunOpenCode.mockResolvedValue({
          success: true,
          output: '',
          durationMs: 500,
          tokensUsed: 10,
        });
        mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

        const result = await eng.reviewPR(makePRContext({ changedFiles: [] }));

        expect(mockRunOpenCode).not.toHaveBeenCalled();
        expect(result.issues).toHaveLength(0);
        expect(result.verdict.ready).toBe(false);
      });

      it('falls back to the legacy path when every agent is explicitly disabled', async () => {
        const eng = new ReviewEngine(
          makeConfig({
            multiAgent: {
              ...DEFAULT_CONFIG.multiAgent,
              enabled: true,
              agents: {
                security: { enabled: false },
                performance: { enabled: false },
                quality: { enabled: false },
                logic: { enabled: false },
              },
            },
          }),
          mockAdapter,
        );
        let capturedSubagents: unknown;
        mockRunOpenCode.mockImplementation(async (_p: string, opts?: { subagents?: unknown }) => {
          capturedSubagents = opts?.subagents;
          return { success: true, output: '', durationMs: 500, tokensUsed: 10 };
        });
        mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

        await eng.reviewPR(multiFilePr);

        expect(capturedSubagents).toBeUndefined();
      });
    });

    it('builds the codebase index from the git repo root so cross-file context matches in a monorepo subdirectory', async () => {
      // Repo-root-relative ChangedFile.path values (e.g. "packages/app/src/util.ts")
      // only match index entries when the index is rooted at the git top-level,
      // not at the working directory (packages/app).
      const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codebase-repo-'));
      const appDir = path.join(repoRoot, 'packages', 'app');
      fs.mkdirSync(path.join(appDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(appDir, 'src', 'util.ts'), 'export function helper(): void {}');
      fs.writeFileSync(
        path.join(appDir, 'src', 'consumer.ts'),
        "import { helper } from './util.js';\nexport function run(): void { helper(); }",
      );
      try {
        vi.mocked(cp.execFile).mockImplementation(((
          _cmd: string,
          args: unknown,
          _opts: unknown,
          cb: unknown,
        ) => {
          const argList = args as string[];
          const callback = cb as (err: Error | null, stdout: string) => void;
          if (argList[0] === 'rev-parse') {
            callback(null, `${repoRoot}\n`);
            return;
          }
          if (argList[0] === 'status') {
            callback(null, '');
            return;
          }
          callback(null, '');
        }) as typeof cp.execFile);

        const monorepoPr = makePRContext({
          changedFiles: [
            {
              path: 'packages/app/src/util.ts',
              status: 'modified',
              additions: 1,
              deletions: 0,
            },
          ],
        });
        const eng = new ReviewEngine(makeConfig({ enableMCP: false, mcpServers: [] }), mockAdapter);
        mockRunOpenCode.mockResolvedValue({
          success: true,
          output: '',
          durationMs: 1000,
          tokensUsed: 100,
        });
        mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

        await eng.reviewPR(
          monorepoPr,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          appDir,
        );

        const optionsArg = mockBuildReviewPrompt.mock.calls[0][2] as {
          codebaseIndexContext?: string;
        };
        expect(optionsArg.codebaseIndexContext ?? '').toContain('helper');
      } finally {
        fs.rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it('invokes onBatchComplete for completed batches with per-batch results', async () => {
      const learningStore = {
        getRelevantLessons: vi.fn().mockResolvedValue([]),
        getFalsePositiveRules: vi.fn().mockResolvedValue([]),
        close: vi.fn(),
      };
      const eng = new ReviewEngine(
        makeConfig({ enableMCP: false, mcpServers: [] }),
        mockAdapter,
        learningStore as never,
      );
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const onBatchComplete = vi.fn().mockResolvedValue(undefined);
      await eng.reviewPR(
        pr,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        onBatchComplete,
      );

      expect(onBatchComplete).toHaveBeenCalled();
      const calls = onBatchComplete.mock.calls as Array<[number, number, ReviewResult]>;
      for (const [idx, total, batchResult] of calls) {
        expect(idx).toBeGreaterThanOrEqual(0);
        expect(total).toBeGreaterThanOrEqual(1);
        expect(batchResult).toBeDefined();
      }
    });

    it('does not fail the review when onBatchComplete throws', async () => {
      const learningStore = {
        getRelevantLessons: vi.fn().mockResolvedValue([]),
        getFalsePositiveRules: vi.fn().mockResolvedValue([]),
        close: vi.fn(),
      };
      const eng = new ReviewEngine(
        makeConfig({ enableMCP: false, mcpServers: [] }),
        mockAdapter,
        learningStore as never,
      );
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const onBatchComplete = vi.fn().mockRejectedValue(new Error('stream broke'));
      const result = await eng.reviewPR(
        pr,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        onBatchComplete,
      );

      expect(result).toBeDefined();
      expect(onBatchComplete).toHaveBeenCalled();
    });
  });

  describe('runFix()', () => {
    const contextMarkdown = '## PR Context\nSome context';

    it('uses one caller-owned signal instead of resetting the per-call timeout', async () => {
      const controller = new AbortController();
      const signalEngine = new ReviewEngine(
        makeConfig({ timeoutMinutes: 20 }),
        mockAdapter,
        undefined,
        undefined,
        undefined,
        undefined,
        controller.signal,
      );
      vi.mocked(getGitStatus).mockReturnValue('');
      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });

      await signalEngine.runFix(42, 0, contextMarkdown);

      expect(mockRunOpenCode).toHaveBeenCalledWith(
        'fix prompt',
        expect.objectContaining({ signal: controller.signal, timeoutMinutes: undefined }),
      );
    });

    it('returns FixResult with changes on success', async () => {
      const mockedGetGitStatus = vi.mocked(getGitStatus);
      mockedGetGitStatus.mockReturnValue(' M src/test.ts\n');

      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 2000 });

      const result = await engine.runFix(42, 1, contextMarkdown);

      expect(result.changesMade).toBe(true);
      expect(mockRunOpenCode).toHaveBeenCalledWith(
        'fix prompt',
        expect.objectContaining({ model: DEFAULT_CONFIG.fixModel }),
      );
    });

    it('returns changesMade=false when no git changes', async () => {
      const mockedGetGitStatus = vi.mocked(getGitStatus);
      mockedGetGitStatus.mockReturnValue('');

      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 2000 });

      const result = await engine.runFix(42, 1, contextMarkdown);

      expect(result.changesMade).toBe(false);
      expect(result.filesChanged).toEqual([]);
    });

    it('handles runOpenCode failure and checks partial output', async () => {
      const mockedGetGitStatus = vi.mocked(getGitStatus);
      mockedGetGitStatus.mockReturnValue(' M src/test.ts\n');

      mockRunOpenCode.mockResolvedValue({ success: false, output: '', durationMs: 3000 });

      const result = await engine.runFix(42, 1, contextMarkdown);

      expect(result.changesMade).toBe(true);
    });

    it('reads .fix-stuck.md and .fix-summary.md if present', async () => {
      const mockedGetGitStatus = vi.mocked(getGitStatus);
      mockedGetGitStatus.mockReturnValue(' M src/test.ts\n');

      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });

      const fsPromises = fs.promises;
      vi.mocked(fsPromises.readFile).mockImplementation(async (path: string) => {
        if (path.includes('.fix-stuck.md')) return 'stuck on merge conflict';
        if (path.includes('.fix-summary.md')) return 'Fixed all issues';
        throw new Error('ENOENT');
      });
      vi.mocked(fsPromises.unlink).mockResolvedValue(undefined);

      const result = await engine.runFix(42, 1, contextMarkdown);

      expect(result.stuck).toBe(true);
      expect(result.stuckReason).toBe('stuck on merge conflict');
      expect(result.summary).toBe('Fixed all issues');
    });

    it('handles MCP errors gracefully in runFix', async () => {
      mockMCPConnect.mockRejectedValue(new Error('MCP connection failed'));
      const mockedGetGitStatus = vi.mocked(getGitStatus);
      mockedGetGitStatus.mockReturnValue('');

      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });

      const result = await engine.runFix(42, 1, contextMarkdown);

      expect(result.changesMade).toBe(false);
    });

    it('uses cachedPR for MCP when provided', async () => {
      const cachedPR = makePRContext({
        changedFiles: [{ path: 'src/app.tsx', status: 'added', additions: 50, deletions: 0 }],
      });
      mockMCPConnect.mockResolvedValue(undefined);
      mockMCPGetLibraryDocs.mockResolvedValue('react docs');
      const mockedGetGitStatus = vi.mocked(getGitStatus);
      mockedGetGitStatus.mockReturnValue('');

      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });

      await engine.runFix(42, 1, contextMarkdown, cachedPR);

      expect(mockGitHubGetPR).not.toHaveBeenCalled();
    });

    it('skips MCP when no servers configured', async () => {
      const eng = new ReviewEngine(makeConfig({ enableMCP: false, mcpServers: [] }), mockAdapter);
      const mockedGetGitStatus = vi.mocked(getGitStatus);
      mockedGetGitStatus.mockReturnValue('');

      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });

      const result = await eng.runFix(42, 1, contextMarkdown);

      expect(mockMCPConnect).not.toHaveBeenCalled();
      expect(result.changesMade).toBe(false);
    });

    it('handles readFile errors for .fix-stuck.md and .fix-summary.md', async () => {
      const mockedGetGitStatus = vi.mocked(getGitStatus);
      mockedGetGitStatus.mockReturnValue('');

      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });

      const result = await engine.runFix(42, 1, contextMarkdown);

      expect(result.stuck).toBe(false);
      expect(result.summary).toBeUndefined();
    });
  });

  describe('runDocs()', () => {
    const contextMarkdown = '## PR Context\nSome context';
    const pr = makePRContext({
      changedFiles: [{ path: 'src/example.ts', status: 'modified', additions: 20, deletions: 0 }],
    });
    // runDocs gates on docs.enabled, so exercise it with the flag enabled.
    let docsEngine: ReviewEngine;

    beforeEach(() => {
      docsEngine = new ReviewEngine(
        makeConfig({ docs: { enabled: true, style: 'auto' } }),
        mockAdapter,
      );
    });

    it('returns FixResult with changes on success', async () => {
      const mockedGetGitStatus = vi.mocked(getGitStatus);
      mockedGetGitStatus.mockReturnValue(' M src/example.ts\n');

      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 2000 });

      const result = await docsEngine.runDocs(pr, contextMarkdown);

      expect(result.changesMade).toBe(true);
      expect(mockBuildDocsPrompt).toHaveBeenCalled();
      expect(mockRunOpenCode).toHaveBeenCalledWith(
        'docs prompt',
        expect.objectContaining({ model: DEFAULT_CONFIG.reviewModel }),
      );
    });

    it('returns changesMade=false when no git changes', async () => {
      const mockedGetGitStatus = vi.mocked(getGitStatus);
      mockedGetGitStatus.mockReturnValue('');

      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 2000 });

      const result = await docsEngine.runDocs(pr, contextMarkdown);

      expect(result.changesMade).toBe(false);
      expect(result.filesChanged).toEqual([]);
    });

    it('reads .docs-summary.md if present', async () => {
      const mockedGetGitStatus = vi.mocked(getGitStatus);
      mockedGetGitStatus.mockReturnValue(' M src/example.ts\n');

      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });

      const fsPromises = fs.promises;
      vi.mocked(fsPromises.readFile).mockImplementation(async (path: string) => {
        if (path.includes('.docs-summary.md')) return 'Documented the changed API';
        throw new Error('ENOENT');
      });
      vi.mocked(fsPromises.unlink).mockResolvedValue(undefined);

      const result = await docsEngine.runDocs(pr, contextMarkdown);

      expect(result.summary).toBe('Documented the changed API');
    });

    it('passes the doc style to the prompt builder', async () => {
      const mockedGetGitStatus = vi.mocked(getGitStatus);
      mockedGetGitStatus.mockReturnValue('');

      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });

      await docsEngine.runDocs(pr, contextMarkdown, undefined, undefined, 'tsdoc');

      expect(mockBuildDocsPrompt).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'tsdoc',
      );
    });

    it('handles runOpenCode failure and checks partial output', async () => {
      const mockedGetGitStatus = vi.mocked(getGitStatus);
      mockedGetGitStatus.mockReturnValue(' M src/example.ts\n');

      mockRunOpenCode.mockResolvedValue({ success: false, output: '', durationMs: 3000 });

      const result = await docsEngine.runDocs(pr, contextMarkdown);

      expect(result.changesMade).toBe(true);
    });

    it('skips the run entirely when docs are disabled', async () => {
      const disabledEngine = new ReviewEngine(makeConfig(), mockAdapter);

      const result = await disabledEngine.runDocs(pr, contextMarkdown);

      expect(result.changesMade).toBe(false);
      expect(result.filesChanged).toEqual([]);
      expect(result.summary).toBeUndefined();
      expect(mockRunOpenCode).not.toHaveBeenCalled();
    });

    it('does not report changes when only .docs-summary.md was written', async () => {
      const mockedGetGitStatus = vi.mocked(getGitStatus);
      const fsPromises = fs.promises;
      let summaryUnlinked = false;
      vi.mocked(fsPromises.unlink).mockImplementation(async (path: string) => {
        if (String(path).includes('.docs-summary.md')) summaryUnlinked = true;
        return undefined;
      });
      vi.mocked(fsPromises.readFile).mockImplementation(async (path: string) => {
        if (String(path).includes('.docs-summary.md')) return 'Summary only';
        throw new Error('ENOENT');
      });
      // Simulate a workspace whose only untracked file is the summary marker:
      // once the engine removes it, git status is clean. If the engine checked
      // status before consuming the marker, the untracked file would report a
      // change that does not exist after cleanup.
      mockedGetGitStatus.mockImplementation(() => (summaryUnlinked ? '' : '?? .docs-summary.md\n'));

      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });

      const result = await docsEngine.runDocs(pr, contextMarkdown);

      expect(result.changesMade).toBe(false);
      expect(result.filesChanged).toEqual([]);
      expect(result.summary).toBe('Summary only');
    });
  });

  describe('runDescribe()', () => {
    const contextMarkdown = '## PR Context\nSome context';
    const pr = makePRContext({
      changedFiles: [{ path: 'src/example.ts', status: 'modified', additions: 20, deletions: 0 }],
    });

    it('returns a non-empty description on success', async () => {
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: 'PR description',
        durationMs: 1500,
      });

      const result = await engine.runDescribe(pr, contextMarkdown);

      expect(mockBuildDescribePrompt).toHaveBeenCalled();
      expect(mockRunOpenCode).toHaveBeenCalledWith(
        'describe prompt',
        expect.objectContaining({ model: DEFAULT_CONFIG.reviewModel }),
      );
      expect(result).toContain('PR description');
    });

    it('uses the resolved describe model override when configured', async () => {
      const describeEngine = new ReviewEngine(makeConfig({ describeModel: 'gpt-4o' }), mockAdapter);
      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });

      await describeEngine.runDescribe(pr, contextMarkdown);

      expect(mockRunOpenCode).toHaveBeenCalledWith(
        'describe prompt',
        expect.objectContaining({ model: 'gpt-4o' }),
      );
    });

    it('returns a fallback message when runOpenCode fails', async () => {
      mockRunOpenCode.mockResolvedValue({ success: false, output: '', durationMs: 500 });

      const result = await engine.runDescribe(pr, contextMarkdown);

      expect(result).toBeTruthy();
      expect(result.length).toBeGreaterThan(0);
    });
  });

  describe('runAudit()', () => {
    it('returns audit result on success', async () => {
      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1500 });

      const expectedResult: ReviewResult = {
        summary: 'Audit complete',
        verdict: {
          ready: false,
          reasoning: 'Issues found',
          autoFixable: true,
          confidence: 'medium',
        },
        strengths: [],
        issues: [],
        stats: { total: 0, critical: 0, important: 0, minor: 0 },
        rawLines: [],
        failedLines: 0,
      };
      mockParseJsonlFile.mockResolvedValue(expectedResult);

      // Scan an EMPTY temporary tree rather than the real `lib/src`. With no
      // workingDirectory the audit walks `process.cwd()`, so the result used to
      // depend on whatever happens to be in the checkout — e.g. a
      // connection-string regex inside `src/utils/redact.ts` that trips the
      // audit secret pass. That is a real (separate, pre-existing) false
      // positive; it must not decide the outcome of a test about the audit
      // success shape.
      const auditDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-empty-'));
      fs.mkdirSync(path.join(auditDir, 'src'), { recursive: true });

      const result = await engine.runAudit(
        'audit prompt content',
        './src',
        'security',
        undefined,
        auditDir,
      );

      fs.rmSync(auditDir, { recursive: true, force: true });

      expect(mockRunOpenCode).toHaveBeenCalledWith(
        'audit prompt',
        expect.objectContaining({ model: DEFAULT_CONFIG.reviewModel }),
      );
      expectPayload(result, expectedResult);
    });

    it('returns empty result when runOpenCode fails', async () => {
      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({ success: false, output: '', durationMs: 500 });

      const result = await engine.runAudit('audit prompt', './src', 'security');

      expect(result.verdict.reasoning).toBe('Audit execution failed');
    });

    it('returns empty result when parseJsonlFile fails', async () => {
      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });
      mockParseJsonlFile.mockRejectedValue(new Error('Parse error'));

      const result = await engine.runAudit('audit prompt', './src', 'security');

      expect(result.verdict.reasoning).toBe('Failed to parse audit output');
    });

    it('handles MCP connection failure gracefully', async () => {
      mockMCPConnect.mockRejectedValue(new Error('MCP failed'));
      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const result = await engine.runAudit('audit prompt', './src', 'security');

      expect(result.verdict).toBeDefined();
      expect(result.summary).toBeDefined();
    });

    it('skips MCP when enableMCP is false', async () => {
      const eng = new ReviewEngine(makeConfig({ enableMCP: false, mcpServers: [] }), mockAdapter);
      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const result = await eng.runAudit('audit prompt', './src', 'security');

      expect(mockMCPConnect).not.toHaveBeenCalled();
      expect(result).toBeDefined();
    });

    it('merges deterministic secret findings into the audit result', async () => {
      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const GITHUB_PAT = ['ghp_', 'aBcDeFgHiJkLmNOpQrStUvWxYz', '0123456789'].join('');
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-audit-secrets-'));
      try {
        fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'src', 'config.ts'), `const t = "${GITHUB_PAT}"`, 'utf-8');
        // Route the (mocked) readFile so only our fixture carries a secret.
        vi.mocked(fs.promises.readFile).mockImplementation(async (p: string | URL | number) => {
          const full = String(p);
          if (full.includes('config.ts')) return Buffer.from(`const t = "${GITHUB_PAT}"`);
          return Buffer.from('');
        });

        const result = await engine.runAudit('audit prompt', 'src', 'security', undefined, tmp);

        const secretIssue = result.issues.find((i) => i.message.startsWith('Hardcoded'));
        expect(secretIssue).toBeDefined();
        expect(secretIssue!.severity).toBe('critical');
        expect(secretIssue!.file).toBe('src/config.ts');
        expect(secretIssue!.inline).toBe(true);
        expect(secretIssue!.message).not.toContain(GITHUB_PAT);
        expect(result.stats.critical).toBe(1);
        expect(result.stats.total).toBe(1);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  });

  // Condition 1: a pass that cannot read its input must be able to say so, and
  // that statement has to reach the published verdict. Before this, an audit
  // that enumerated 19 files and read none of them (run 37090355702) returned
  // the same shape as one that read all 19 and found nothing.
  describe('trust block (unreadable inputs)', () => {
    it('reports the audit secret pass as unreadable when it cannot read the target', async () => {
      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-trust-unreadable-'));
      try {
        fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'src', 'config.ts'), 'const t = 1;', 'utf-8');

        const realOpen = (await vi.importActual<typeof import('fs')>('fs')).promises.open;
        vi.mocked(fs.promises.open).mockImplementation(async () => {
          throw new Error('EACCES: simulated unreadable file');
        });

        const result = await engine.runAudit('audit prompt', 'src', 'security', undefined, tmp);

        // The audit reported an unscanned-file issue...
        expect(result.issues.some((i) => i.message.startsWith('Secret scan could not read'))).toBe(
          true,
        );
        // ...and, new: the trust block agrees, rather than reading as clean.
        expect(result.trust).toBeDefined();
        expect(result.trust?.exhaustive).toBe(false);
        expect(result.trust?.failedClosed).toBe(true);
        expect(result.trust?.statement).toContain('UNSCANNED');

        vi.mocked(fs.promises.open).mockImplementation(realOpen);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('reports an audit that read its target cleanly as exhaustive', async () => {
      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-trust-clean-'));
      try {
        fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'src', 'config.ts'), 'const t = 1;', 'utf-8');

        const result = await engine.runAudit('audit prompt', 'src', 'security', undefined, tmp);

        expect(result.trust?.exhaustive).toBe(true);
        expect(result.trust?.failedClosed).toBe(false);
        expect(result.trust?.statement).toContain('Every pass read every input');
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('captures the source line an LLM finding points at, so its anchor is verifiable', async () => {
      // Gap (a): model-reported findings used to carry a bare line number, so
      // anchorsChecked read 0 for exactly the findings a reader cares about.
      // The engine now reads the anchored line before publication; this proves
      // it, by pointing a synthetic finding at a real line of a real staged
      // file and asserting the captured text matches it.
      const pr = makePRContext();
      const eng = new ReviewEngine(makeConfig(), mockAdapter);
      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });
      const target = pr.changedFiles[0]?.path as string;
      mockParseJsonlFile.mockResolvedValue({
        ...mockEmptyResult(),
        issues: [
          {
            type: 'issue' as const,
            severity: 'minor' as const,
            file: target,
            line: 1,
            message: 'Model-reported finding',
          },
        ],
        stats: { total: 1, critical: 0, important: 0, minor: 1 },
      });

      const dir = makeStagedWorkDir(pr);
      try {
        const expected = fs.readFileSync(path.join(dir, target), 'utf-8').split('\n')[0];
        const result = await eng.reviewPR(pr, { workingDirectory: dir });

        expect(result.issues[0]?.anchorSha).toBe(pr.headSha);
        expect(result.issues[0]?.anchorText).toBe(expected);
        // With a captured line the anchor is text-verifiable, not merely
        // range-checkable — which is what makes the count meaningful.
        expect(result.issues[0]?.anchorText).toBeTruthy();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('does not fabricate an anchor line for a file it could not read', async () => {
      const pr = makePRContext();
      const eng = new ReviewEngine(makeConfig(), mockAdapter);
      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });
      mockParseJsonlFile.mockResolvedValue({
        ...mockEmptyResult(),
        issues: [
          {
            type: 'issue' as const,
            severity: 'minor' as const,
            file: 'src/does-not-exist-anywhere.ts',
            line: 3,
            message: 'Points at a file that is not there',
          },
        ],
        stats: { total: 1, critical: 0, important: 0, minor: 1 },
      });

      const result = await reviewStaged(eng, pr);

      // No captured line means no text verification — and, critically, no
      // invented one. Resolution will treat it as range-checkable at best and
      // stale if the file cannot be read at all.
      expect(result.issues[0]?.anchorText).toBeUndefined();
      expect(result.issues[0]?.anchorSha).toBe(pr.headSha);
    });

    it('stamps every published finding with the commit it was computed against', async () => {
      const pr = makePRContext();
      const eng = new ReviewEngine(makeConfig(), mockAdapter);
      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });
      mockParseJsonlFile.mockResolvedValue({
        ...mockEmptyResult(),
        issues: [
          {
            type: 'issue' as const,
            severity: 'minor' as const,
            file: 'src/app.ts',
            line: 12,
            message: 'Minor nit',
            anchorText: 'const x = 1;',
          },
        ],
        stats: { total: 1, critical: 0, important: 0, minor: 1 },
      });

      const result = await reviewStaged(eng, pr);

      expect(result.issues[0]?.anchorSha).toBe(pr.headSha);
      expect(result.trust?.headSha).toBe(pr.headSha);
    });
  });

  describe('runAnalyze()', () => {
    const issueContextMarkdown = '## Issue #123\nSome description';

    it('returns analysis plan markdown on success', async () => {
      const engWithMCP = new ReviewEngine(
        makeConfig({
          enableMCP: true,
          mcpServers: [{ name: 'context7', type: 'local', command: ['node', 'server.js'] }],
        }),
        mockAdapter,
      );
      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });

      const fsPromises = fs.promises;
      vi.mocked(fsPromises.readFile).mockResolvedValue('# Implementation Plan\n\n1. Fix the bug');
      vi.mocked(fsPromises.unlink).mockResolvedValue(undefined);

      const result = await engWithMCP.runAnalyze(123, issueContextMarkdown);

      expect(mockBuildAnalyzePrompt).toHaveBeenCalledWith(
        { projectContext: DEFAULT_CONFIG.projectContext.description || undefined },
        issueContextMarkdown,
      );
      expect(mockRunOpenCode).toHaveBeenCalledWith(
        'analyze prompt',
        expect.objectContaining({ model: DEFAULT_CONFIG.reviewModel, timeoutMinutes: 10 }),
      );
      expect(result).toBe('# Implementation Plan\n\n1. Fix the bug');
    });

    it('returns error markdown when runOpenCode fails', async () => {
      mockRunOpenCode.mockResolvedValue({ success: false, output: '', durationMs: 500 });

      const result = await engine.runAnalyze(123, issueContextMarkdown);

      expect(result).toBe(
        '⚠️ **Analysis Failed**: OpenCode CLI was unable to complete the codebase analysis.',
      );
    });

    it('returns error markdown when analysis-plan.md cannot be read', async () => {
      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });

      const fsPromises = fs.promises;
      vi.mocked(fsPromises.readFile).mockRejectedValue(new Error('ENOENT'));

      const result = await engine.runAnalyze(123, issueContextMarkdown);

      expect(result).toBe(
        '⚠️ **Analysis Error**: Could not read generated `.opencode/analysis-plan.md` file.',
      );
    });

    it('works with custom config', async () => {
      const eng = new ReviewEngine(makeConfig({ enableMCP: false, mcpServers: [] }), mockAdapter);
      mockRunOpenCode.mockResolvedValue({ success: true, output: '', durationMs: 1000 });

      const fsPromises = fs.promises;
      vi.mocked(fsPromises.readFile).mockResolvedValue('# Plan');
      vi.mocked(fsPromises.unlink).mockResolvedValue(undefined);

      const result = await eng.runAnalyze(123, issueContextMarkdown);

      expect(result).toBe('# Plan');
    });
  });

  describe('buildPRContextString() patch truncation', () => {
    it('truncates patch when exceeding maxLinesPerFile', async () => {
      const lineCount = 1000;
      const maxLines = 100;
      const lines = Array.from({ length: lineCount }, (_, i) => `+line ${i + 1}`);
      const patch = lines.join('\n');

      const pr = makePRContext({
        changedFiles: [
          {
            path: 'src/large.ts',
            status: 'modified' as const,
            additions: 200,
            deletions: 800,
            patch,
          },
        ],
      });

      const eng = new ReviewEngine(
        makeConfig({ maxLinesPerFile: maxLines, enableMCP: false, mcpServers: [] }),
        mockAdapter,
      );

      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(pr);

      const contextArg = mockBuildReviewPrompt.mock.calls[0][1];

      expect(contextArg).toContain('### File Diffs');
      expect(contextArg).toContain(
        `[Patch truncated: ${lineCount - maxLines} remaining lines omitted. Use the 'read' tool to inspect the full file at src/large.ts]`,
      );
      expect(contextArg).toContain('+line 1');
      expect(contextArg).toContain('+line 100');
      expect(contextArg).not.toContain('+line 101');
    });

    it('does not truncate patches within maxLinesPerFile', async () => {
      const patch = '+line 1\n+line 2\n+line 3';

      const pr = makePRContext({
        changedFiles: [
          {
            path: 'src/small.ts',
            status: 'modified' as const,
            additions: 3,
            deletions: 0,
            patch,
          },
        ],
      });

      const eng = new ReviewEngine(
        makeConfig({ maxLinesPerFile: 100, enableMCP: false, mcpServers: [] }),
        mockAdapter,
      );

      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(pr);

      const contextArg = mockBuildReviewPrompt.mock.calls[0][1];

      expect(contextArg).toContain('+line 1');
      expect(contextArg).toContain('+line 3');
      expect(contextArg).not.toContain('[Patch truncated');
    });

    it('includes patches for all files even when some exceed maxLinesPerFile', async () => {
      const largeLines = Array.from({ length: 200 }, (_, i) => `+large ${i + 1}`);
      const largePatch = largeLines.join('\n');

      const pr = makePRContext({
        changedFiles: [
          {
            path: 'src/large.ts',
            status: 'modified' as const,
            additions: 100,
            deletions: 100,
            patch: largePatch,
          },
          {
            path: 'src/small.ts',
            status: 'added' as const,
            additions: 2,
            deletions: 0,
            patch: '+new file\n+second line',
          },
        ],
      });

      const eng = new ReviewEngine(
        makeConfig({ maxLinesPerFile: 50, enableMCP: false, mcpServers: [] }),
        mockAdapter,
      );

      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(pr);

      const contextArg = mockBuildReviewPrompt.mock.calls[0][1];

      expect(contextArg).toContain('[Patch truncated: 150 remaining lines omitted');
      expect(contextArg).toContain('**src/small.ts** (2 lines):');
      expect(contextArg).toContain('+new file');
    });
  });

  describe('git blame awareness', () => {
    const PR_COMMIT = 'f0e2a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c';
    const OLD_COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e';

    function porcelainOutput(): string {
      return [
        `${OLD_COMMIT} 1 1 1`,
        'author Alice',
        'author-mail <alice@example.com>',
        'author-time 1700000000',
        'author-tz +0000',
        'committer Alice',
        'committer-mail <alice@example.com>',
        'committer-time 1700000000',
        'committer-tz +0000',
        'summary Old code',
        '\tpre-existing line',
        `${PR_COMMIT} 1 2 1`,
        'author Bob',
        'author-mail <bob@example.com>',
        'author-time 1720000000',
        'author-tz +0000',
        'committer Bob',
        'committer-mail <bob@example.com>',
        'committer-time 1720000000',
        'committer-tz +0000',
        'summary New code',
        '\tnew line',
      ].join('\n');
    }

    it('renders per-file blame annotations inside buildPRContextString', () => {
      const pr = makePRContext({
        changedFiles: [
          {
            path: 'src/test.ts',
            status: 'modified' as const,
            additions: 2,
            deletions: 0,
            patch: '@@ -1,2 +1,2 @@\n- old\n+ new',
          },
        ],
      });
      const blameData = new Map<string, Map<number, import('../src/types/index.js').BlameInfo>>([
        [
          'src/test.ts',
          new Map([
            [1, { commitSha: OLD_COMMIT, author: 'Alice', date: '2023-11-14', isInPRDiff: false }],
            [2, { commitSha: PR_COMMIT, author: 'Bob', date: '2024-07-03', isInPRDiff: true }],
          ]),
        ],
      ]);

      const eng = new ReviewEngine(makeConfig({ enableMCP: false, mcpServers: [] }), mockAdapter);
      const { context } = eng.buildPRContextString(pr, undefined, false, blameData);

      expect(context).toContain('### Git Blame Annotations');
      expect(context).toContain(
        `- Line 1 — pre-existing @Alice, 2023-11-14, ${OLD_COMMIT.slice(0, 7)}`,
      );
      expect(context).toContain(
        `- Line 2 — [PR CHANGE] @Bob, 2024-07-03, ${PR_COMMIT.slice(0, 7)}`,
      );
    });

    it('collapses contiguous lines with identical blame into a range', () => {
      const pr = makePRContext({
        changedFiles: [
          { path: 'src/a.ts', status: 'modified' as const, additions: 3, deletions: 0, patch: 'x' },
        ],
      });
      const blameData = new Map([
        [
          'src/a.ts',
          new Map([
            [10, { commitSha: OLD_COMMIT, author: 'Alice', date: '2023-11-14', isInPRDiff: false }],
            [11, { commitSha: OLD_COMMIT, author: 'Alice', date: '2023-11-14', isInPRDiff: false }],
            [12, { commitSha: PR_COMMIT, author: 'Bob', date: '2024-07-03', isInPRDiff: true }],
          ]),
        ],
      ]);

      const eng = new ReviewEngine(makeConfig({ enableMCP: false, mcpServers: [] }), mockAdapter);
      const { context } = eng.buildPRContextString(pr, undefined, false, blameData);

      expect(context).toContain('- Lines 10-11 — pre-existing @Alice, 2023-11-14');
      expect(context).toContain('- Line 12 — [PR CHANGE] @Bob, 2024-07-03');
    });

    it('injects blame annotations into the review context via reviewPR', async () => {
      const pr = makePRContext({
        baseSha: 'b'.repeat(40),
        changedFiles: [
          {
            path: 'src/test.ts',
            status: 'modified' as const,
            additions: 2,
            deletions: 0,
            patch: '@@ -1,2 +1,2 @@\n- old\n+new\n+extra',
          },
        ],
      });
      const eng = new ReviewEngine(makeConfig({ enableMCP: false, mcpServers: [] }), mockAdapter);

      vi.mocked(cp.execFile).mockImplementation((_cmd, args, _opts, cb) => {
        const callback = cb as (err: Error | null, stdout?: string) => void;
        if (args[0] === 'rev-list') callback(null, PR_COMMIT);
        else if (args[0] === 'blame') callback(null, porcelainOutput());
        else callback(null, '');
      });
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(pr);

      const contextArg = mockBuildReviewPrompt.mock.calls[0][1];
      expect(contextArg).toContain('### Git Blame Annotations');
      expect(contextArg).toContain('[PR CHANGE]');
      expect(contextArg).toContain('pre-existing');
      expect(mockBuildReviewPrompt.mock.calls[0][2]).toMatchObject({ blameAware: true });
    });

    it('skips blame when includePreExisting enables full audit mode', async () => {
      const pr = makePRContext({
        changedFiles: [
          {
            path: 'src/test.ts',
            status: 'modified' as const,
            additions: 1,
            deletions: 0,
            patch: '@@ -1 +1 @@\n- old\n+new',
          },
        ],
      });
      const eng = new ReviewEngine(
        makeConfig({ enableMCP: false, mcpServers: [], review: { includePreExisting: true } }),
        mockAdapter,
      );

      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(pr);

      const contextArg = mockBuildReviewPrompt.mock.calls[0][1];
      expect(contextArg).not.toContain('### Git Blame Annotations');
      expect(mockBuildReviewPrompt.mock.calls[0][2]).toMatchObject({ blameAware: false });
    });

    it('blames from the resolved repository root and at the head commit', async () => {
      const pr = makePRContext({
        baseSha: 'b'.repeat(40),
        headSha: 'abcdef1234567890',
        changedFiles: [
          {
            path: 'packages/app/src/test.ts',
            status: 'modified' as const,
            additions: 2,
            deletions: 0,
            patch: '@@ -1,2 +1,2 @@\n- old\n+new',
          },
        ],
      });
      const eng = new ReviewEngine(makeConfig({ enableMCP: false, mcpServers: [] }), mockAdapter);

      vi.mocked(cp.execFile).mockImplementation((_cmd, args, _opts, cb) => {
        const callback = cb as (err: Error | null, stdout?: string) => void;
        if (args[0] === 'rev-parse') callback(null, '/resolved/repo/root');
        else if (args[0] === 'rev-list') callback(null, PR_COMMIT);
        else if (args[0] === 'blame') callback(null, porcelainOutput());
        else callback(null, '');
      });
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(pr);

      const blameCall = vi.mocked(cp.execFile).mock.calls.find((c) => c[1][0] === 'blame');
      expect(blameCall).toBeDefined();
      // Repo-root-relative paths are resolved against the git top-level, not workDir.
      expect(blameCall![2]).toMatchObject({ cwd: '/resolved/repo/root' });
      // Blame runs against the head commit so line numbers align with the patch.
      expect(blameCall![1]).toContain('abcdef1234567890');
    });

    it('derives the per-file blame cap from the configured splitThreshold', async () => {
      // A tiny configured splitThreshold means the 2-line hunk exceeds the cap,
      // so blame is skipped entirely for the file (observable: no blame call).
      const pr = makePRContext({
        baseSha: 'b'.repeat(40),
        changedFiles: [
          {
            path: 'src/test.ts',
            status: 'modified' as const,
            additions: 2,
            deletions: 0,
            patch: '@@ -1,2 +1,2 @@\n- old\n+new',
          },
        ],
      });
      const eng = new ReviewEngine(
        makeConfig({
          enableMCP: false,
          mcpServers: [],
          review: { reviewBudget: { enabled: true, summaryThreshold: 500, splitThreshold: 1 } },
        }),
        mockAdapter,
      );

      vi.mocked(cp.execFile).mockImplementation((_cmd, args, _opts, cb) => {
        const callback = cb as (err: Error | null, stdout?: string) => void;
        if (args[0] === 'rev-list') callback(null, PR_COMMIT);
        else callback(null, '');
      });
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(pr);

      const blameCall = vi.mocked(cp.execFile).mock.calls.find((c) => c[1][0] === 'blame');
      expect(blameCall).toBeUndefined();
      const contextArg = mockBuildReviewPrompt.mock.calls[0][1];
      expect(contextArg).not.toContain('### Git Blame Annotations');
      expect(mockBuildReviewPrompt.mock.calls[0][2]).toMatchObject({ blameAware: false });
    });

    it('renders uncommitted lines as working-tree changes', () => {
      const pr = makePRContext({
        changedFiles: [
          { path: 'src/a.ts', status: 'modified' as const, additions: 1, deletions: 0, patch: 'x' },
        ],
      });
      const blameData = new Map<string, Map<number, import('../src/types/index.js').BlameInfo>>([
        [
          'src/a.ts',
          new Map([
            [5, { commitSha: '0'.repeat(40), author: 'Dev', date: '2023-11-14', isInPRDiff: true }],
          ]),
        ],
      ]);
      const eng = new ReviewEngine(makeConfig({ enableMCP: false, mcpServers: [] }), mockAdapter);
      const { context } = eng.buildPRContextString(pr, undefined, false, blameData);
      expect(context).toContain('- Line 5 — [PR CHANGE] @Dev, 2023-11-14, working tree');
      expect(context).not.toContain('0000000');
    });

    it('escapes markdown-significant characters in author names', () => {
      const pr = makePRContext({
        changedFiles: [
          { path: 'src/a.ts', status: 'modified' as const, additions: 1, deletions: 0, patch: 'x' },
        ],
      });
      const blameData = new Map<string, Map<number, import('../src/types/index.js').BlameInfo>>([
        [
          'src/a.ts',
          new Map([
            [
              3,
              { commitSha: OLD_COMMIT, author: 'a*b[c]`d', date: '2023-11-14', isInPRDiff: false },
            ],
          ]),
        ],
      ]);
      const eng = new ReviewEngine(makeConfig({ enableMCP: false, mcpServers: [] }), mockAdapter);
      const { context } = eng.buildPRContextString(pr, undefined, false, blameData);
      expect(context).toContain('@a\\*b\\[c\\]\\`d');
    });

    it('omits blame annotations for lines hidden by patch truncation', () => {
      const body = Array.from({ length: 30 }, (_, i) => ` line${i + 1}`).join('\n');
      const patch = '@@ -1,31 +1,31 @@\n' + body + '\n+newline';
      const pr = makePRContext({
        changedFiles: [
          {
            path: 'src/big.ts',
            status: 'modified' as const,
            additions: 1,
            deletions: 0,
            patch,
          },
        ],
      });
      const blameData = new Map<string, Map<number, import('../src/types/index.js').BlameInfo>>([
        [
          'src/big.ts',
          new Map([
            [1, { commitSha: OLD_COMMIT, author: 'Alice', date: '2023-11-14', isInPRDiff: false }],
            [15, { commitSha: PR_COMMIT, author: 'Bob', date: '2024-07-03', isInPRDiff: true }],
            [31, { commitSha: PR_COMMIT, author: 'Bob', date: '2024-07-03', isInPRDiff: true }],
          ]),
        ],
      ]);
      const eng = new ReviewEngine(
        makeConfig({ enableMCP: false, mcpServers: [], maxLinesPerFile: 6 }),
        mockAdapter,
      );
      const { context } = eng.buildPRContextString(pr, undefined, false, blameData);
      expect(context).toContain('[Patch truncated:');
      // Line 1 is inside the first 6 patch lines; 15 and 31 are not.
      expect(context).toContain('- Line 1 — pre-existing @Alice');
      expect(context).not.toContain('- Line 15 —');
      expect(context).not.toContain('- Line 31 —');
      expect(context).toContain(
        'blame annotations for 2 line(s) past the truncated diff are omitted',
      );
    });

    it('filters batch blame data down to each batch file set', async () => {
      const pr = makePRContext({
        baseSha: 'b'.repeat(40),
        changedFiles: ['a', 'b', 'c', 'd'].map((name) => ({
          path: `src/${name}.ts`,
          status: 'modified' as const,
          additions: 2,
          deletions: 0,
          patch: '@@ -1,2 +1,2 @@\n- old\n+new',
        })),
      });
      const eng = new ReviewEngine(
        makeConfig({ enableMCP: false, mcpServers: [], batchSize: 2 }),
        mockAdapter,
      );

      vi.mocked(cp.execFile).mockImplementation((_cmd, args, _opts, cb) => {
        const callback = cb as (err: Error | null, stdout?: string) => void;
        if (args[0] === 'rev-list') callback(null, PR_COMMIT);
        else if (args[0] === 'blame') callback(null, porcelainOutput());
        else callback(null, '');
      });
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());
      mockMCPConnect.mockResolvedValue(undefined);

      await eng.reviewPR(pr);

      // Batch 0 covers a.ts/b.ts, batch 1 covers c.ts/d.ts. Each batch prompt
      // only renders blame annotations for the files in that batch.
      const batch0Context = mockBuildReviewPrompt.mock.calls[0][1];
      const batch1Context = mockBuildReviewPrompt.mock.calls[1][1];
      expect(batch0Context).toContain('**src/a.ts**');
      expect(batch0Context).toContain('### Git Blame Annotations');
      expect(batch0Context).not.toContain('**src/c.ts**');
      expect(batch1Context).toContain('**src/c.ts**');
      expect(batch1Context).toContain('### Git Blame Annotations');
      expect(batch1Context).not.toContain('**src/a.ts**');
    });

    it('falls back to merge-base when baseSha is unavailable', async () => {
      const pr = makePRContext({
        baseRef: 'main',
        baseSha: undefined,
        changedFiles: [
          {
            path: 'src/test.ts',
            status: 'modified' as const,
            additions: 2,
            deletions: 0,
            patch: '@@ -1,2 +1,2 @@\n- old\n+new',
          },
        ],
      });
      const eng = new ReviewEngine(makeConfig({ enableMCP: false, mcpServers: [] }), mockAdapter);

      vi.mocked(cp.execFile).mockImplementation((_cmd, args, _opts, cb) => {
        const callback = cb as (err: Error | null, stdout?: string) => void;
        if (args[0] === 'merge-base') callback(null, 'MERGE_BASE_SHA');
        else if (args[0] === 'rev-list') callback(null, PR_COMMIT);
        else if (args[0] === 'blame') callback(null, porcelainOutput());
        else callback(null, '');
      });
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(pr);

      const mergeBaseCall = vi.mocked(cp.execFile).mock.calls.find((c) => c[1][0] === 'merge-base');
      expect(mergeBaseCall).toBeDefined();
      const contextArg = mockBuildReviewPrompt.mock.calls[0][1];
      expect(contextArg).toContain('### Git Blame Annotations');
    });

    it('treats the head commit as the PR scope when no base is resolvable', async () => {
      const pr = makePRContext({
        baseRef: '',
        baseSha: undefined,
        changedFiles: [
          {
            path: 'src/test.ts',
            status: 'modified' as const,
            additions: 2,
            deletions: 0,
            patch: '@@ -1,2 +1,2 @@\n- old\n+new',
          },
        ],
      });
      const eng = new ReviewEngine(makeConfig({ enableMCP: false, mcpServers: [] }), mockAdapter);

      vi.mocked(cp.execFile).mockImplementation((_cmd, args, _opts, cb) => {
        const callback = cb as (err: Error | null, stdout?: string) => void;
        if (args[0] === 'blame') callback(null, porcelainOutput());
        else callback(null, '');
      });
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(pr);

      // Blame still runs, scoped to the head commit.
      const blameCall = vi.mocked(cp.execFile).mock.calls.find((c) => c[1][0] === 'blame');
      expect(blameCall).toBeDefined();
      const contextArg = mockBuildReviewPrompt.mock.calls[0][1];
      expect(contextArg).toContain('### Git Blame Annotations');
    });

    it('degrades gracefully when the PR commit scope cannot be resolved', async () => {
      const pr = makePRContext({
        baseSha: 'b'.repeat(40),
        changedFiles: [
          {
            path: 'src/test.ts',
            status: 'modified' as const,
            additions: 2,
            deletions: 0,
            patch: '@@ -1,2 +1,2 @@\n- old\n+new',
          },
        ],
      });
      const eng = new ReviewEngine(makeConfig({ enableMCP: false, mcpServers: [] }), mockAdapter);

      vi.mocked(cp.execFile).mockImplementation((_cmd, _args, _opts, cb) => {
        const callback = cb as (err: Error | null, stdout?: string) => void;
        callback(new Error('shallow clone: commit not reachable'), '');
      });
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(pr);

      const blameCall = vi.mocked(cp.execFile).mock.calls.find((c) => c[1][0] === 'blame');
      expect(blameCall).toBeUndefined();
      const contextArg = mockBuildReviewPrompt.mock.calls[0][1];
      expect(contextArg).not.toContain('### Git Blame Annotations');
      expect(mockBuildReviewPrompt.mock.calls[0][2]).toMatchObject({ blameAware: false });
    });
  });

  describe('token budget / complexity heuristic', () => {
    it('simple file gets reduced context when token budget is enabled', async () => {
      const smallPatch = '+line 1\n+line 2';
      const pr = makePRContext({
        changedFiles: [
          {
            path: 'simple/config.ts',
            status: 'modified' as const,
            additions: 2,
            deletions: 0,
            patch: smallPatch,
          },
        ],
      });

      const eng = new ReviewEngine(
        makeConfig({
          maxLinesPerFile: 200,
          enableMCP: false,
          mcpServers: [],
          review: {
            ...DEFAULT_CONFIG.review,
            tokenBudget: {
              enabled: true,
              maxLinesComplex: 200,
              maxLinesSimple: 10,
              complexityThreshold: 30,
              simpleThreshold: 10,
            },
          },
        }),
        mockAdapter,
      );

      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(pr);

      const contextArg = mockBuildReviewPrompt.mock.calls[0][1];
      expect(contextArg).toContain('Token budget:');
      expect(contextArg).toContain('(complexity score:');
    });

    it('complex file gets full context when token budget is enabled', async () => {
      const lines = Array.from(
        { length: 5 },
        (_, i) => `+function foo${i}() {\n+  if (x && y) {\n+    bar();\n+  }\n+}`,
      );
      const patch = lines.join('\n');

      const pr = makePRContext({
        changedFiles: [
          {
            path: 'src/complex.ts',
            status: 'modified' as const,
            additions: 100,
            deletions: 20,
            patch,
          },
        ],
      });

      const eng = new ReviewEngine(
        makeConfig({
          maxLinesPerFile: 200,
          enableMCP: false,
          mcpServers: [],
          review: {
            ...DEFAULT_CONFIG.review,
            tokenBudget: {
              enabled: true,
              maxLinesComplex: 200,
              maxLinesSimple: 10,
              complexityThreshold: 30,
              simpleThreshold: 10,
            },
          },
        }),
        mockAdapter,
      );

      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(pr);

      const contextArg = mockBuildReviewPrompt.mock.calls[0][1];
      expect(contextArg).toContain('Token budget:');
      const scoreMatch = contextArg.match(/complexity score: ([\d.]+)/);
      expect(scoreMatch).not.toBeNull();
      if (scoreMatch) {
        expect(Number.parseFloat(scoreMatch[1])).toBeGreaterThan(30);
      }
      expect(contextArg).not.toContain('[Patch truncated');
    });

    it('all files get equal treatment when token budget is disabled (backward compat)', async () => {
      const pr = makePRContext({
        changedFiles: [
          {
            path: 'src/small.ts',
            status: 'modified' as const,
            additions: 3,
            deletions: 0,
            patch: '+line 1\n+line 2\n+line 3',
          },
        ],
      });

      const eng = new ReviewEngine(
        makeConfig({ maxLinesPerFile: 100, enableMCP: false, mcpServers: [] }),
        mockAdapter,
      );

      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(pr);

      const contextArg = mockBuildReviewPrompt.mock.calls[0][1];
      expect(contextArg).not.toContain('Token budget:');
      expect(contextArg).not.toContain('complexity score:');
    });

    it('no patch files get score 0 and fall back to maxLinesPerFile', async () => {
      const pr = makePRContext({
        changedFiles: [
          {
            path: 'src/nopatch.ts',
            status: 'added' as const,
            additions: 100,
            deletions: 0,
          },
        ],
      });

      const eng = new ReviewEngine(
        makeConfig({
          maxLinesPerFile: 200,
          enableMCP: false,
          mcpServers: [],
          review: {
            ...DEFAULT_CONFIG.review,
            tokenBudget: {
              enabled: true,
              maxLinesComplex: 200,
              maxLinesSimple: 10,
              complexityThreshold: 30,
              simpleThreshold: 10,
            },
          },
        }),
        mockAdapter,
      );

      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(pr);

      const contextArg = mockBuildReviewPrompt.mock.calls[0][1];
      expect(contextArg).not.toContain('Token budget:');
      expect(contextArg).not.toContain('**src/nopatch.ts**');
      expect(contextArg).toContain('### Changed Files');
      expect(contextArg).toContain('src/nopatch.ts (added, +100/-0)');
    });
  });

  describe('cleanup()', () => {
    const mcpConfig = makeConfig({
      enableMCP: true,
      mcpServers: [{ name: 'context7', type: 'local', command: ['node', 'server.js'] }],
    });

    async function makeMcpEngine(): Promise<ReviewEngine> {
      const eng = new ReviewEngine(mcpConfig, mockAdapter);
      mockMCPConnect.mockResolvedValue(undefined);
      mockMCPGetLibraryDocs.mockResolvedValue('');
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 10,
        tokensUsed: 1,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());
      await eng.reviewPR(makePRContext({ number: 7100 }));
      return eng;
    }

    it('completes cleanup without loading MCP when it was never used', async () => {
      mockMCPDisconnect.mockResolvedValue(undefined);

      await expect(engine.cleanup()).resolves.toBeUndefined();
      expect(mcpState.imports).toBe(0);
      expect(mockMCPDisconnect).not.toHaveBeenCalled();
    });

    it('completes cleanup successfully after MCP was initialized', async () => {
      const eng = await makeMcpEngine();
      mockMCPDisconnect.mockResolvedValue(undefined);

      await expect(eng.cleanup()).resolves.toBeUndefined();
      expect(mockMCPDisconnect).toHaveBeenCalled();
    });

    it('handles MCP disconnect failure gracefully', async () => {
      const eng = await makeMcpEngine();
      mockMCPDisconnect.mockRejectedValue(new Error('Disconnect failed'));

      await expect(eng.cleanup()).resolves.toBeUndefined();
    });

    it('closes learning store when present', async () => {
      const learningStore = {
        close: vi.fn().mockResolvedValue(undefined),
      };
      const eng = new ReviewEngine(makeConfig(), mockAdapter, learningStore as never);
      mockMCPDisconnect.mockResolvedValue(undefined);

      await eng.cleanup();

      expect(learningStore.close).toHaveBeenCalled();
    });

    it('handles learning store close failure gracefully', async () => {
      const learningStore = {
        close: vi.fn().mockRejectedValue(new Error('Close failed')),
      };
      const eng = new ReviewEngine(makeConfig(), mockAdapter, learningStore as never);
      mockMCPDisconnect.mockResolvedValue(undefined);

      await expect(eng.cleanup()).resolves.toBeUndefined();
    });

    it('times out and warns when cleanup takes too long', async () => {
      const eng = await makeMcpEngine();
      vi.useFakeTimers();
      try {
        mockMCPDisconnect.mockImplementation(() => new Promise(() => {}));

        const cleanupPromise = eng.cleanup();
        await vi.advanceTimersByTimeAsync(15_000);
        await expect(cleanupPromise).resolves.toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    }, 20000);
  });

  describe('buildCommitMessages ref resolution', () => {
    // Regression: the old code used `pr.headRef || pr.headSha`, i.e. a BRANCH
    // NAME whenever one was present. In a `pull_request` job actions/checkout
    // leaves the contributor's branch as a remote-tracking ref only, with no
    // local branch, and `git log <base>..<branch>` does not DWIM — so it died
    // with "ambiguous argument" and every review silently lost its commit
    // context. Observed live on docs/campaign-state-v2:
    //   fatal: ambiguous argument '332f4775..docs/campaign-state-v2'
    //
    // This runs against a REAL git repository rather than a mocked execFile, so
    // the test exercises actual ref resolution. A mock would happily return
    // whatever the code asked for and prove nothing.
    type EngineInternals = {
      buildCommitMessages: (pr: PRContext, dir: string) => Promise<unknown>;
    };

    // The file-level `node:child_process` mock stubs execFile, which is exactly
    // the function buildCommitMessages drives. Restore the real one here so the
    // test runs real git; the rest of the suite keeps its mock.
    let actualExecFile: typeof import('node:child_process').execFile;
    beforeEach(async () => {
      const actual =
        await vi.importActual<typeof import('node:child_process')>('node:child_process');
      actualExecFile = actual.execFile;
      vi.mocked(cp.execFile).mockImplementation(actualExecFile as never);
    });
    afterEach(() => {
      vi.mocked(cp.execFile).mockReset();
    });
    const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
    const mkRepo = (): { dir: string; base: string; head: string } => {
      const dir = execFileSync('mktemp', ['-d']).toString().trim();
      const git = (args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf-8' });
      git(['init', '-q', '-b', 'main', '.']);
      git(['config', 'user.email', 't@example.com']);
      git(['config', 'user.name', 't']);
      require('node:fs').writeFileSync(`${dir}/f`, 'a');
      git(['add', '-A']);
      git(['commit', '-qm', 'base commit']);
      const base = git(['rev-parse', 'HEAD']).trim();
      git(['checkout', '-qb', 'feature-branch']);
      require('node:fs').writeFileSync(`${dir}/f`, 'b');
      git(['commit', '-qam', 'the feature commit']);
      const head = git(['rev-parse', 'HEAD']).trim();
      // Simulate the PR checkout: no local branch, only remote-tracking refs.
      git(['update-ref', '-d', 'refs/heads/feature-branch']);
      git(['checkout', '-q', '--detach', head]);
      return { dir, base, head };
    };

    const call = async (pr: Partial<PRContext>, dir: string): Promise<string | undefined> => {
      const { ReviewEngine } = await import('../src/engine.js');
      const engine = new ReviewEngine(DEFAULT_CONFIG, mockGitHubGetPR() as never);
      const internals = engine as unknown as EngineInternals;
      return (await internals.buildCommitMessages(pr as PRContext, dir)) as string | undefined;
    };

    // Mutation notes, so the coverage claim is not overstated:
    //
    //   restoring the whole original body           -> 3 failed  (the bug)
    //   swapping to [headRef, headSha] order         -> 0 failed
    //   dropping the bare-head fallback               -> 1 failed
    //
    // The second is a NON-SEMANTIC mutation: the candidate loop tries every
    // head until one resolves, so once the loop exists the ordering genuinely
    // no longer matters. Only the original's single-shot `headRef || headSha`
    // was ever broken. Documented rather than forced — a test that could only
    // distinguish argument order would be asserting an implementation detail.
    it('resolves a head that exists ONLY as a remote-tracking ref', async () => {
      const { dir, base, head } = mkRepo();
      // headRef is what the old code preferred, and it is now a dead local ref.
      const out = await call(
        { headRef: 'feature-branch', headSha: head, baseSha: base, baseRef: 'main' },
        dir,
      );
      expect(out, 'commit context was lost entirely').toBeTruthy();
      expect(out).toContain('the feature commit');
    }, 30_000);

    it('resolves when the base SHA is also a dangling ref but the head is live', async () => {
      const { dir, base, head } = mkRepo();
      require('node:child_process').execFileSync('git', ['update-ref', '-d', 'refs/heads/main'], {
        cwd: dir,
      });
      const out = await call(
        { headRef: 'feature-branch', headSha: head, baseSha: base, baseRef: 'gone' },
        dir,
      );
      expect(out).toContain('the feature commit');
    }, 30_000);

    it('falls back to a bare head log when neither side resolves as a range', async () => {
      const { dir, head } = mkRepo();
      const out = await call(
        { headRef: 'feature-branch', headSha: head, baseSha: '0'.repeat(40), baseRef: 'nope' },
        dir,
      );
      expect(out).toContain('the feature commit');
    }, 30_000);

    it('returns undefined when there is no head at all', async () => {
      const { dir } = mkRepo();
      expect(
        await call({ headRef: undefined, headSha: undefined, baseSha: 'main' }, dir),
      ).toBeUndefined();
    }, 30_000);
  });

  describe('linter integration', () => {
    const mockSpawnSync = vi.mocked(cp.spawnSync);
    const mockExecFile = vi.mocked(cp.execFile);
    const prLinter = makePRContext();

    beforeEach(() => {
      // REF-002: repo-file linters require operator opt-in; enable for the
      // execution-path tests below (gate-off is covered by its own test).
      vi.stubEnv('OPENCODE_ENABLE_REPO_LINTERS', '1');
      mockSpawnSync.mockReturnValue({
        stdout: '',
        stderr: '',
        status: 0,
        pid: 0,
        output: [],
        signal: null,
      } as never);
      // Linters now use async execFile; default to empty success for linter commands,
      // while preserving the global beforeEach's empty for codebase-index probes.
      mockExecFile.mockImplementation(((
        cmd: string,
        _args: string[],
        _opts: unknown,
        cb: unknown,
      ) => {
        const callback = cb as (err: Error | null, stdout?: string, stderr?: string) => void;
        if (cmd === 'eslint' || cmd === 'ruff') {
          callback(null, '', '');
        } else {
          (callback as (err: Error | null, stdout?: string) => void)(null, '');
        }
      }) as never);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('skips linters when no linters configured', async () => {
      const eng = new ReviewEngine(makeConfig({ linters: [] }), mockAdapter);

      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 500,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(prLinter);

      expect(mockSpawnSync).not.toHaveBeenCalled();
    });

    it('runs linters when configured', async () => {
      const eng = new ReviewEngine(
        makeConfig({
          linters: [{ pattern: '**/*.ts', command: 'eslint', args: ['--format', 'json'] }],
        }),
        mockAdapter,
      );

      const eslintJson = JSON.stringify([
        {
          filePath: 'src/test.ts',
          messages: [
            {
              line: 5,
              column: 1,
              severity: 'warning',
              ruleId: 'no-unused-vars',
              message: 'x is unused',
            },
          ],
        },
      ]);
      mockSpawnSync.mockReturnValue({
        stdout: eslintJson,
        stderr: '',
        status: 0,
        pid: 0,
        output: [],
        signal: null,
      } as never);
      mockExecFile.mockImplementation(((
        cmd: string,
        _args: string[],
        _opts: unknown,
        cb: unknown,
      ) => {
        const callback = cb as (err: Error | null, stdout?: string, stderr?: string) => void;
        if (cmd === 'eslint') callback(null, eslintJson, '');
        else (callback as (err: Error | null, stdout?: string) => void)(null, '');
      }) as never);

      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 500,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(prLinter);

      expect(mockExecFile).toHaveBeenCalledWith(
        'eslint',
        expect.arrayContaining(['--format', 'json', 'src/test.ts']),
        expect.any(Object),
        expect.any(Function),
      );
    });

    it('matches linters only to files matching pattern', async () => {
      const eng = new ReviewEngine(
        makeConfig({
          linters: [{ pattern: '**/*.py', command: 'ruff' }],
        }),
        mockAdapter,
      );
      const pr = makePRContext({
        changedFiles: [
          { path: 'src/test.ts', status: 'modified', additions: 10, deletions: 2, patch: 'diff' },
          { path: 'src/test.py', status: 'modified', additions: 5, deletions: 1, patch: 'diff' },
        ],
      });

      mockSpawnSync.mockReturnValue({
        stdout: '',
        stderr: '',
        status: 0,
        pid: 0,
        output: [],
        signal: null,
      } as never);
      mockExecFile.mockImplementation(((
        cmd: string,
        _args: string[],
        _opts: unknown,
        cb: unknown,
      ) => {
        const callback = cb as (err: Error | null, stdout?: string, stderr?: string) => void;
        if (cmd === 'ruff') callback(null, '', '');
        else (callback as (err: Error | null, stdout?: string) => void)(null, '');
      }) as never);

      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 500,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(pr);

      // Should only run ruff for .py files, not .ts
      expect(mockExecFile).toHaveBeenCalledWith(
        'ruff',
        expect.arrayContaining(['src/test.py']),
        expect.any(Object),
        expect.any(Function),
      );
      expect(mockExecFile).not.toHaveBeenCalledWith(
        'ruff',
        expect.arrayContaining(['src/test.ts']),
        expect.any(Object),
      );
    });

    it('gracefully handles linter failure', async () => {
      const eng = new ReviewEngine(
        makeConfig({
          linters: [{ pattern: '**/*.ts', command: 'eslint' }],
        }),
        mockAdapter,
      );

      mockSpawnSync.mockImplementation(() => {
        throw new Error('Command not found');
      });
      mockExecFile.mockImplementation(((
        cmd: string,
        _args: string[],
        _opts: unknown,
        cb: unknown,
      ) => {
        const callback = cb as (err: Error | null, stdout?: string, stderr?: string) => void;
        if (cmd === 'eslint') callback(new Error('Command not found'));
        else (callback as (err: Error | null, stdout?: string) => void)(null, '');
      }) as never);

      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 500,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const result = await eng.reviewPR(prLinter);
      expect(result).toBeDefined();
    });

    it('deduplicates AI findings against linter output', async () => {
      const eng = new ReviewEngine(
        makeConfig({
          linters: [{ pattern: '**/*.ts', command: 'eslint', parseFormat: 'eslint' }],
        }),
        mockAdapter,
      );

      const dedupJson = JSON.stringify([
        {
          filePath: 'src/test.ts',
          messages: [{ line: 5, severity: 2, ruleId: 'no-unused-vars', message: 'x is unused' }],
        },
      ]);
      mockSpawnSync.mockReturnValue({
        stdout: dedupJson,
        stderr: '',
        status: 0,
        pid: 0,
        output: [],
        signal: null,
      } as never);
      mockExecFile.mockImplementation(((
        cmd: string,
        _args: string[],
        _opts: unknown,
        cb: unknown,
      ) => {
        const callback = cb as (err: Error | null, stdout?: string, stderr?: string) => void;
        if (cmd === 'eslint') callback(null, dedupJson, '');
        else (callback as (err: Error | null, stdout?: string) => void)(null, '');
      }) as never);

      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 500,
      });

      const aiResult: ReviewResult = {
        summary: 'Found issues',
        verdict: {
          ready: false,
          reasoning: 'Issues found',
          autoFixable: false,
          confidence: 'medium',
        },
        strengths: [],
        issues: [
          {
            type: 'issue',
            severity: 'important',
            file: 'src/test.ts',
            line: 5,
            message: 'x is unused, declared but never used',
            suggestion: 'Remove unused variable',
          },
          {
            type: 'issue',
            severity: 'critical',
            file: 'src/test.ts',
            line: 10,
            message: 'SQL injection risk',
            suggestion: 'Use parameterized queries',
          },
        ],
        stats: { total: 2, critical: 1, important: 1, minor: 0 },
        rawLines: [],
        failedLines: 0,
      };
      mockParseJsonlFile.mockResolvedValue(aiResult);

      const result = await reviewStaged(eng, prLinter);

      // Issue at line 5 should be suppressed (linter matches), issue at line 10 should remain
      expect(result.issues.length).toBe(1);
      expect(result.issues[0].line).toBe(10);
      expect(result.issues[0].message).toContain('SQL injection');
      // Stats should reflect dedup
      expect(result.stats.total).toBe(1);
      expect(result.stats.critical).toBe(1);
      expect(result.stats.important).toBe(0);
    });

    it('recalculates stats after dedup', async () => {
      const eng = new ReviewEngine(
        makeConfig({
          linters: [{ pattern: '**/*.ts', command: 'eslint', parseFormat: 'eslint' }],
        }),
        mockAdapter,
      );

      const recalcJson = JSON.stringify([
        {
          filePath: 'src/test.ts',
          messages: [
            { line: 5, severity: 2, ruleId: 'no-unused-vars', message: 'x is unused' },
            { line: 10, severity: 2, ruleId: 'no-console', message: 'Unexpected console' },
          ],
        },
      ]);
      mockSpawnSync.mockReturnValue({
        stdout: recalcJson,
        stderr: '',
        status: 0,
        pid: 0,
        output: [],
        signal: null,
      } as never);
      mockExecFile.mockImplementation(((
        cmd: string,
        _args: string[],
        _opts: unknown,
        cb: unknown,
      ) => {
        const callback = cb as (err: Error | null, stdout?: string, stderr?: string) => void;
        if (cmd === 'eslint') callback(null, recalcJson, '');
        else (callback as (err: Error | null, stdout?: string) => void)(null, '');
      }) as never);

      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 500,
      });

      const aiResult: ReviewResult = {
        summary: 'Test',
        verdict: { ready: false, reasoning: 'test', autoFixable: false, confidence: 'low' },
        strengths: [],
        issues: [
          {
            type: 'issue',
            severity: 'critical',
            file: 'src/test.ts',
            line: 5,
            message: 'x is unused, declared but not used',
          },
          {
            type: 'issue',
            severity: 'important',
            file: 'src/test.ts',
            line: 10,
            message: 'Unexpected console statement found',
          },
          {
            type: 'issue',
            severity: 'minor',
            file: 'src/test.ts',
            line: 15,
            message: 'minor style',
          },
        ],
        stats: { total: 3, critical: 1, important: 1, minor: 1 },
        rawLines: [],
        failedLines: 0,
      };
      mockParseJsonlFile.mockResolvedValue(aiResult);

      const result = await reviewStaged(eng, prLinter);

      expect(result.issues.length).toBe(1);
      expect(result.stats.total).toBe(1);
      expect(result.stats.critical).toBe(0);
      expect(result.stats.important).toBe(0);
      expect(result.stats.minor).toBe(1);
    });

    it('preserves failedBatches when linter dedup rebuilds the result', async () => {
      const eng = new ReviewEngine(
        makeConfig({
          linters: [{ pattern: '**/*.ts', command: 'eslint', parseFormat: 'eslint' }],
        }),
        mockAdapter,
      );

      // > batchSize (3) files forces the concurrent batch path where
      // failedBatches is tracked.
      const pr = makePRContext({
        changedFiles: [
          { path: 'src/a.ts', status: 'modified', additions: 10, deletions: 2, patch: 'diff' },
          { path: 'src/b.ts', status: 'modified', additions: 10, deletions: 2, patch: 'diff' },
          { path: 'src/c.ts', status: 'modified', additions: 10, deletions: 2, patch: 'diff' },
          { path: 'src/test.ts', status: 'modified', additions: 10, deletions: 2, patch: 'diff' },
        ],
      });

      const preserveJson = JSON.stringify([
        {
          filePath: 'src/test.ts',
          messages: [{ line: 5, severity: 2, ruleId: 'no-unused-vars', message: 'x is unused' }],
        },
      ]);
      mockSpawnSync.mockReturnValue({
        stdout: preserveJson,
        stderr: '',
        status: 0,
        pid: 0,
        output: [],
        signal: null,
      } as never);
      mockExecFile.mockImplementation(((
        cmd: string,
        _args: string[],
        _opts: unknown,
        cb: unknown,
      ) => {
        const callback = cb as (err: Error | null, stdout?: string, stderr?: string) => void;
        if (cmd === 'eslint') callback(null, preserveJson, '');
        else (callback as (err: Error | null, stdout?: string) => void)(null, '');
      }) as never);

      mockMCPConnect.mockResolvedValue(undefined);

      // Batch 1 review fails => 1 failed batch; batch 2 and the synthesis pass
      // succeed so the parsed result flows through the linter dedup branch.
      mockRunOpenCode
        .mockResolvedValueOnce({
          success: false,
          output: '',
          durationMs: 1000,
          tokensUsed: 500,
        })
        .mockResolvedValueOnce({
          success: true,
          output: '',
          durationMs: 1000,
          tokensUsed: 500,
        })
        .mockResolvedValueOnce({
          success: true,
          output: '',
          durationMs: 1000,
          tokensUsed: 500,
        });

      const aiResult: ReviewResult = {
        summary: 'Found issues',
        verdict: {
          ready: false,
          reasoning: 'Issues found',
          autoFixable: false,
          confidence: 'medium',
        },
        strengths: [],
        issues: [
          {
            type: 'issue',
            severity: 'important',
            file: 'src/test.ts',
            line: 5,
            message: 'x is unused, declared but never used',
            suggestion: 'Remove unused variable',
          },
          {
            type: 'issue',
            severity: 'critical',
            file: 'src/test.ts',
            line: 10,
            message: 'SQL injection risk',
            suggestion: 'Use parameterized queries',
          },
        ],
        stats: { total: 2, critical: 1, important: 1, minor: 0 },
        rawLines: [],
        failedLines: 0,
      };
      mockParseJsonlFile.mockResolvedValue(aiResult);

      const result = await reviewStaged(eng, pr);

      // Dedup fires (line 5 suppressed) but the partial-review marker survives.
      expect(result.issues.length).toBe(1);
      expect(result.failedBatches).toBe(1);
    });

    it('skips linter execution when the repo-linters gate is off (REF-002, fail-open)', async () => {
      vi.stubEnv('OPENCODE_ENABLE_REPO_LINTERS', '');
      const eng = new ReviewEngine(
        makeConfig({
          linters: [{ pattern: '**/*.ts', command: 'eslint', args: ['--format', 'json'] }],
        }),
        mockAdapter,
      );

      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 500,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const result = await eng.reviewPR(prLinter);

      expect(mockExecFile).not.toHaveBeenCalledWith(
        'eslint',
        expect.anything(),
        expect.any(Object),
        expect.any(Function),
      );
      expect(result).toBeDefined();
    });

    it('appends engine isolation flags before `--` when the gate is on (REF-002)', async () => {
      const eng = new ReviewEngine(
        makeConfig({
          linters: [{ pattern: '**/*.ts', command: 'eslint', args: ['--format', 'json'] }],
        }),
        mockAdapter,
      );

      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 500,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(prLinter);

      expect(mockExecFile).toHaveBeenCalledWith(
        'eslint',
        expect.arrayContaining(['--format', 'json', '--no-config-lookup', '--', 'src/test.ts']),
        expect.any(Object),
        expect.any(Function),
      );
      // Isolation flag must precede `--` so checkout config is never discovered.
      const call = vi.mocked(cp.execFile).mock.calls.find((c) => (c as unknown[])[0] === 'eslint');
      const args = (call as unknown[])[1] as string[];
      expect(args.indexOf('--no-config-lookup')).toBeLessThan(args.indexOf('--'));
    });

    it('warns but still executes a gate-on unisolated linter (REF-002)', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn');
      try {
        const eng = new ReviewEngine(
          makeConfig({
            linters: [{ pattern: '**/*.rb', command: 'rubocop', args: ['--format', 'json'] }],
          }),
          mockAdapter,
        );
        const pr = makePRContext({
          changedFiles: [
            {
              path: 'src/victim.rb',
              status: 'modified',
              additions: 5,
              deletions: 1,
              patch: 'diff',
            },
          ],
        });

        mockMCPConnect.mockResolvedValue(undefined);
        mockRunOpenCode.mockResolvedValue({
          success: true,
          output: '',
          durationMs: 1000,
          tokensUsed: 500,
        });
        mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

        await eng.reviewPR(pr);

        // Warn-only: checkout config will be loaded and executed, but the run proceeds.
        expect(warnSpy).toHaveBeenCalledWith(
          'Running linter "rubocop" without config-discovery isolation: checkout config will be loaded and executed (operator opted in via OPENCODE_ENABLE_REPO_LINTERS)',
        );
        expect(mockExecFile).toHaveBeenCalledWith(
          'rubocop',
          ['--format', 'json', '--', 'src/victim.rb'],
          expect.any(Object),
          expect.any(Function),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('review budget modes', () => {
    function makePatch(lineCount: number): string {
      return Array.from({ length: lineCount }, (_, i) => `+line ${i + 1}`).join('\n');
    }

    function makeLargePR(lineCount: number): PRContext {
      return makePRContext({
        changedFiles: [
          {
            path: 'src/large.ts',
            status: 'modified' as const,
            additions: lineCount,
            deletions: 0,
            patch: makePatch(lineCount),
          },
        ],
      });
    }

    function makeBudgetEnabledConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
      return makeConfig({
        enableMCP: false,
        mcpServers: [],
        ...overrides,
        review: {
          ...DEFAULT_CONFIG.review,
          reviewBudget: { enabled: true, summaryThreshold: 500, splitThreshold: 1000 },
          ...((overrides.review || {}) as Record<string, unknown>),
        },
      });
    }

    function budgetModeArg(): unknown {
      return mockBuildReviewPrompt.mock.calls[0][2];
    }

    beforeEach(() => {
      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });
    });

    it('uses full mode below the summary threshold', async () => {
      const eng = new ReviewEngine(makeBudgetEnabledConfig(), mockAdapter);
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(makeLargePR(100));

      expect(mockBuildReviewPrompt).toHaveBeenCalled();
      expect(budgetModeArg()).toMatchObject({ budgetMode: 'full', totalDiffLines: 100 });
    });

    it('uses summary mode exactly at the summary threshold (500 lines)', async () => {
      const eng = new ReviewEngine(makeBudgetEnabledConfig(), mockAdapter);
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const result = await eng.reviewPR(makeLargePR(500));

      expect(budgetModeArg()).toMatchObject({ budgetMode: 'summary', totalDiffLines: 500 });
      expect(result.summary).not.toContain('Large PR Detected');
    });

    it('uses summary mode at the summary threshold with budget banner', async () => {
      const eng = new ReviewEngine(makeBudgetEnabledConfig(), mockAdapter);
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const result = await eng.reviewPR(makeLargePR(600));

      expect(budgetModeArg()).toMatchObject({ budgetMode: 'summary', totalDiffLines: 600 });
      expect(result.summary).not.toContain('Large PR Detected');
    });

    it('uses split mode exactly at the split threshold (1000 lines)', async () => {
      const eng = new ReviewEngine(makeBudgetEnabledConfig(), mockAdapter);
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const result = await eng.reviewPR(makeLargePR(1000));

      expect(budgetModeArg()).toMatchObject({ budgetMode: 'split', totalDiffLines: 1000 });
      expect(result.summary).toContain('Large PR Detected');
      expect(result.summary).toContain('split');
    });

    it('uses split mode above the split threshold and prepends a split recommendation', async () => {
      const eng = new ReviewEngine(makeBudgetEnabledConfig(), mockAdapter);
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const result = await eng.reviewPR(makeLargePR(1500));

      expect(budgetModeArg()).toMatchObject({ budgetMode: 'split', totalDiffLines: 1500 });
      expect(result.summary).toContain('Large PR Detected');
      expect(result.summary).toContain('split');
    });

    it('always uses full mode when budget review is disabled', async () => {
      const eng = new ReviewEngine(
        makeConfig({
          enableMCP: false,
          mcpServers: [],
          review: {
            ...DEFAULT_CONFIG.review,
            reviewBudget: { enabled: false, summaryThreshold: 500, splitThreshold: 1000 },
          },
        }),
        mockAdapter,
      );
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const result = await eng.reviewPR(makeLargePR(2000));

      expect(budgetModeArg()).toMatchObject({ budgetMode: 'full' });
      expect(result.summary).not.toContain('Large PR Detected');
    });

    it('defaults to full mode when reviewBudget is not configured', async () => {
      const eng = new ReviewEngine(makeConfig({ enableMCP: false, mcpServers: [] }), mockAdapter);
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const result = await eng.reviewPR(makeLargePR(2000));

      expect(budgetModeArg()).toMatchObject({ budgetMode: 'full' });
      expect(result.summary).not.toContain('Large PR Detected');
    });

    it('respects custom thresholds', async () => {
      const eng = new ReviewEngine(
        makeConfig({
          enableMCP: false,
          mcpServers: [],
          review: {
            ...DEFAULT_CONFIG.review,
            reviewBudget: { enabled: true, summaryThreshold: 100, splitThreshold: 1000 },
          },
        }),
        mockAdapter,
      );
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      await eng.reviewPR(makeLargePR(150));

      expect(budgetModeArg()).toMatchObject({ budgetMode: 'summary' });
    });

    it('computes budget mode from total diff lines across multiple files', async () => {
      const eng = new ReviewEngine(makeBudgetEnabledConfig(), mockAdapter);
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const pr = makePRContext({
        changedFiles: [
          {
            path: 'src/a.ts',
            status: 'modified' as const,
            additions: 300,
            deletions: 0,
            patch: makePatch(300),
          },
          {
            path: 'src/b.ts',
            status: 'modified' as const,
            additions: 300,
            deletions: 0,
            patch: makePatch(300),
          },
        ],
      });

      await eng.reviewPR(pr);

      expect(budgetModeArg()).toMatchObject({ budgetMode: 'summary', totalDiffLines: 600 });
    });

    it('does not inject budget-mode instructions into per-batch prompts', async () => {
      const eng = new ReviewEngine(makeBudgetEnabledConfig({ batchSize: 1 }), mockAdapter);
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());

      const pr = makePRContext({
        changedFiles: [
          {
            path: 'src/a.ts',
            status: 'modified' as const,
            additions: 600,
            deletions: 0,
            patch: makePatch(600),
          },
          {
            path: 'src/b.ts',
            status: 'modified' as const,
            additions: 600,
            deletions: 0,
            patch: makePatch(600),
          },
        ],
      });

      await eng.reviewPR(pr);

      expect(mockBuildReviewPrompt).toHaveBeenCalled();
      for (const call of mockBuildReviewPrompt.mock.calls) {
        const options = call[2] as { budgetMode?: string; totalDiffLines?: number };
        expect(options.budgetMode).toBeUndefined();
        expect(options.totalDiffLines).toBeUndefined();
      }
    });

    it('prepends the split banner on the single-batch execution-failure path', async () => {
      const eng = new ReviewEngine(makeBudgetEnabledConfig(), mockAdapter);
      mockRunOpenCode.mockResolvedValue({
        success: false,
        output: '',
        durationMs: 1000,
        tokensUsed: 100,
      });

      const result = await eng.reviewPR(makeLargePR(1500));

      expect(result.summary).toContain('Large PR Detected');
      expect(result.summary).toContain('split');
      expect(result.verdict.reasoning).toBe('Review execution failed');
    });
  });

  describe('token usage / cost telemetry', () => {
    const pr = makePRContext();

    function makeCostTrackingConfig(
      overrides: Partial<AgentConfig> = {},
      costTracking: { enabled?: boolean; verbosity?: 'off' | 'summary' | 'detailed' } = {},
    ): AgentConfig {
      return makeConfig({
        enableMCP: false,
        mcpServers: [],
        ...overrides,
        review: {
          ...DEFAULT_CONFIG.review,
          costTracking: {
            enabled: costTracking.enabled ?? true,
            verbosity: costTracking.verbosity ?? 'summary',
          },
          ...((overrides.review || {}) as Record<string, unknown>),
        },
      });
    }

    beforeEach(() => {
      mockMCPConnect.mockResolvedValue(undefined);
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 500,
        promptTokens: 400,
        completionTokens: 100,
      });
      mockParseJsonlFile.mockResolvedValue(mockEmptyResult());
    });

    it('returns null telemetry before any pipeline run', () => {
      expect(engine.getLastTelemetry()).toBeNull();
    });

    it('accumulates token usage after a review run', async () => {
      const eng = new ReviewEngine(makeCostTrackingConfig(), mockAdapter);

      await eng.reviewPR(pr);

      const telemetry = eng.getLastTelemetry();
      expect(telemetry).not.toBeNull();
      expect(telemetry?.totalTokens).toBe(500);
      expect(telemetry?.promptTokens).toBe(400);
      expect(telemetry?.completionTokens).toBe(100);
      expect(telemetry?.durationMs).toBe(1000);
    });

    it('attaches summary usage to the review result', async () => {
      const eng = new ReviewEngine(makeCostTrackingConfig(), mockAdapter);

      const result = await eng.reviewPR(pr);

      expect(result.usage).toEqual({
        totalTokens: 500,
        durationMs: 1000,
        estimatedCost: undefined,
      });
    });

    it('attaches full breakdown for detailed verbosity', async () => {
      const eng = new ReviewEngine(
        makeCostTrackingConfig({}, { verbosity: 'detailed' }),
        mockAdapter,
      );

      const result = await eng.reviewPR(pr);

      expect(result.usage).toEqual({
        totalTokens: 500,
        promptTokens: 400,
        completionTokens: 100,
        durationMs: 1000,
        estimatedCost: undefined,
      });
    });

    it('does not attach usage when cost tracking is disabled', async () => {
      const eng = new ReviewEngine(makeCostTrackingConfig({}, { enabled: false }), mockAdapter);

      const result = await eng.reviewPR(pr);

      expect(result.usage).toBeUndefined();
    });

    it('estimates cost from configured rates', async () => {
      const eng = new ReviewEngine(
        makeCostTrackingConfig({
          review: {
            ...DEFAULT_CONFIG.review,
            costTracking: {
              enabled: true,
              verbosity: 'detailed',
              inputCostPer1K: 0.01,
              outputCostPer1K: 0.02,
            },
          },
        }),
        mockAdapter,
      );

      const result = await eng.reviewPR(pr);

      expect(result.usage?.estimatedCost).toBeCloseTo(0.004 + 0.002, 6);
    });

    it('prices the uncovered remainder when only the prompt side is parsed', async () => {
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 500,
        promptTokens: 300,
      });

      const eng = new ReviewEngine(
        makeCostTrackingConfig({
          review: {
            ...DEFAULT_CONFIG.review,
            costTracking: {
              enabled: true,
              verbosity: 'detailed',
              inputCostPer1K: 0.01,
              outputCostPer1K: 0.02,
            },
          },
        }),
        mockAdapter,
      );

      const result = await eng.reviewPR(pr);

      // 300 prompt tokens priced at the input rate plus the 200 uncovered
      // tokens priced at the same (input) rate — partial parsing must not
      // silently drop the remainder.
      expect(result.usage?.promptTokens).toBe(300);
      expect(result.usage?.completionTokens).toBeUndefined();
      expect(result.usage?.estimatedCost).toBeCloseTo((500 / 1000) * 0.01, 6);
    });

    it('prices the full total as input tokens when no breakdown is parsed', async () => {
      mockRunOpenCode.mockResolvedValue({
        success: true,
        output: '',
        durationMs: 1000,
        tokensUsed: 500,
      });

      const eng = new ReviewEngine(
        makeCostTrackingConfig({
          review: {
            ...DEFAULT_CONFIG.review,
            costTracking: {
              enabled: true,
              verbosity: 'detailed',
              inputCostPer1K: 0.01,
              outputCostPer1K: 0.02,
            },
          },
        }),
        mockAdapter,
      );

      const result = await eng.reviewPR(pr);

      expect(result.usage?.promptTokens).toBeUndefined();
      expect(result.usage?.completionTokens).toBeUndefined();
      expect(result.usage?.estimatedCost).toBeCloseTo((500 / 1000) * 0.01, 6);
    });

    it('falls back to known model rates when config rates are absent', async () => {
      const eng = new ReviewEngine(
        makeCostTrackingConfig(
          { reviewModel: 'anthropic/claude-3-5-sonnet' },
          { verbosity: 'detailed' },
        ),
        mockAdapter,
      );

      const result = await eng.reviewPR(pr);

      const expected = (400 / 1000) * 0.003 + (100 / 1000) * 0.015;
      expect(result.usage?.estimatedCost).toBeCloseTo(expected, 6);
    });

    it('leaves estimatedCost undefined for unknown free models', async () => {
      const eng = new ReviewEngine(
        makeCostTrackingConfig({ reviewModel: 'opencode/muse-spark-1.3-contributor-free' }),
        mockAdapter,
      );

      const result = await eng.reviewPR(pr);

      expect(result.usage?.estimatedCost).toBeUndefined();
    });

    it('writes a JSONL cost log when exposure is enabled', async () => {
      const eng = new ReviewEngine(makeCostTrackingConfig(), mockAdapter);

      await eng.reviewPR(pr);

      const appendFile = fs.promises.appendFile;
      expect(appendFile).toHaveBeenCalled();
      const [, content] = (appendFile as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(content).toContain('"totalTokens":500');
    });

    it('attributes batch and synthesis tokens to their own models in multi-batch reviews', async () => {
      mockRunOpenCode
        .mockResolvedValueOnce({
          success: true,
          output: '',
          durationMs: 100,
          tokensUsed: 100,
          promptTokens: 80,
          completionTokens: 20,
        })
        .mockResolvedValueOnce({
          success: true,
          output: '',
          durationMs: 100,
          tokensUsed: 100,
          promptTokens: 80,
          completionTokens: 20,
        })
        .mockResolvedValueOnce({
          success: true,
          output: '',
          durationMs: 200,
          tokensUsed: 50,
          promptTokens: 40,
          completionTokens: 10,
        });
      mockParseJsonlFile
        .mockResolvedValueOnce(mockEmptyResult())
        .mockResolvedValueOnce(mockEmptyResult())
        .mockResolvedValueOnce(mockEmptyResult());

      const eng = new ReviewEngine(
        makeCostTrackingConfig(
          {
            reviewModel: 'gpt-4o',
            synthesisModel: 'claude-3-5-sonnet',
            batchSize: 2,
          },
          { verbosity: 'detailed' },
        ),
        mockAdapter,
      );

      const multiBatchPR = makePRContext({
        changedFiles: [
          { path: 'src/a.ts', status: 'modified', additions: 10, deletions: 0 },
          { path: 'src/b.ts', status: 'modified', additions: 10, deletions: 0 },
          { path: 'src/c.ts', status: 'modified', additions: 10, deletions: 0 },
          { path: 'src/d.ts', status: 'modified', additions: 10, deletions: 0 },
        ],
      });

      const result = await eng.reviewPR(multiBatchPR);

      const telemetry = eng.getLastTelemetry();
      expect(telemetry?.totalTokens).toBe(250);
      expect(telemetry?.promptTokens).toBe(200);
      expect(telemetry?.completionTokens).toBe(50);
      // Batch duration uses wall-clock (not the sum of concurrent batch
      // durations = 400); ~200ms synthesis plus the tiny batch loop elapsed.
      expect(telemetry?.durationMs).toBeGreaterThanOrEqual(200);
      expect(telemetry?.durationMs).toBeLessThan(300);
      // Batch tokens priced at gpt-4o, synthesis tokens at claude-3-5-sonnet.
      const gpt4oCost = (160 / 1000) * 0.0025 + (40 / 1000) * 0.01;
      const claudeCost = (40 / 1000) * 0.003 + (10 / 1000) * 0.015;
      expect(result.usage?.estimatedCost).toBeCloseTo(gpt4oCost + claudeCost, 6);
    });

    it('writes per-call cost log entries instead of cumulative snapshots', async () => {
      mockRunOpenCode
        .mockResolvedValueOnce({
          success: true,
          output: '',
          durationMs: 100,
          tokensUsed: 100,
          promptTokens: 80,
          completionTokens: 20,
        })
        .mockResolvedValueOnce({
          success: true,
          output: '',
          durationMs: 100,
          tokensUsed: 100,
          promptTokens: 80,
          completionTokens: 20,
        })
        .mockResolvedValueOnce({
          success: true,
          output: '',
          durationMs: 200,
          tokensUsed: 50,
          promptTokens: 40,
          completionTokens: 10,
        });
      mockParseJsonlFile
        .mockResolvedValueOnce(mockEmptyResult())
        .mockResolvedValueOnce(mockEmptyResult())
        .mockResolvedValueOnce(mockEmptyResult());

      const eng = new ReviewEngine(
        makeCostTrackingConfig(
          {
            reviewModel: 'gpt-4o',
            synthesisModel: 'claude-3-5-sonnet',
            batchSize: 2,
          },
          { verbosity: 'detailed' },
        ),
        mockAdapter,
      );

      const multiBatchPR = makePRContext({
        changedFiles: [
          { path: 'src/a.ts', status: 'modified', additions: 10, deletions: 0 },
          { path: 'src/b.ts', status: 'modified', additions: 10, deletions: 0 },
          { path: 'src/c.ts', status: 'modified', additions: 10, deletions: 0 },
          { path: 'src/d.ts', status: 'modified', additions: 10, deletions: 0 },
        ],
      });

      await eng.reviewPR(multiBatchPR);

      const appendFile = fs.promises.appendFile as ReturnType<typeof vi.fn>;
      expect(appendFile).toHaveBeenCalledTimes(2);
      const firstEntry = appendFile.mock.calls[0][1] as string;
      const secondEntry = appendFile.mock.calls[1][1] as string;
      expect(firstEntry).toContain('"totalTokens":200');
      expect(firstEntry).toContain('"model":"gpt-4o"');
      // Second entry is the synthesis call's delta (50), not the cumulative 250.
      expect(secondEntry).toContain('"totalTokens":50');
      expect(secondEntry).toContain('"model":"claude-3-5-sonnet"');
    });
  });

  describe('lessons / MCP-docs cache keys', () => {
    const keys = ReviewEngine as unknown as {
      lessonsKey: (filePaths: string[]) => string;
      mcpDocsKey: (libraries: string[]) => string;
    };

    it('is order-insensitive and dedupes entries', () => {
      expect(keys.lessonsKey(['b', 'a'])).toBe(keys.lessonsKey(['a', 'b', 'a']));
      expect(keys.mcpDocsKey(['y', 'x'])).toBe(keys.mcpDocsKey(['x', 'y', 'x']));
    });

    it('never collides on commas inside entries (NUL-separated)', () => {
      expect(keys.lessonsKey(['a,b', 'c'])).not.toBe(keys.lessonsKey(['a', 'b,c']));
      expect(keys.mcpDocsKey(['a,b', 'c'])).not.toBe(keys.mcpDocsKey(['a', 'b,c']));
    });

    it('invalidateCaches() clears seeded lessons and MCP-docs entries', () => {
      const peer = engine as unknown as {
        lessonsCache: { lessons: string[]; filePaths: string; timestamp: number } | null;
        mcpDocsCache: { docs: string; libraries: string; timestamp: number } | null;
      };
      peer.lessonsCache = { lessons: ['stale'], filePaths: 'stale-key', timestamp: Date.now() };
      peer.mcpDocsCache = { docs: 'stale-docs', libraries: 'stale-key', timestamp: Date.now() };
      expect(() => engine.invalidateCaches()).not.toThrow();
      expect(peer.lessonsCache).toBeNull();
      expect(peer.mcpDocsCache).toBeNull();
    });
  });
});
