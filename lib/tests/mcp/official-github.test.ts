import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockDownloadTool,
  mockExtractTar,
  mockExtractZip,
  mockCacheDir,
  mockFind,
  mockVerifyChecksum,
} = vi.hoisted(() => ({
  mockDownloadTool: vi.fn(),
  mockExtractTar: vi.fn(),
  mockExtractZip: vi.fn(),
  mockCacheDir: vi.fn(),
  mockFind: vi.fn(),
  mockVerifyChecksum: vi.fn(),
}));

vi.mock('@actions/tool-cache', () => ({
  downloadTool: mockDownloadTool,
  extractTar: mockExtractTar,
  extractZip: mockExtractZip,
  cacheDir: mockCacheDir,
  find: mockFind,
}));

vi.mock('../../src/utils/checksum.js', () => ({
  verifyChecksum: mockVerifyChecksum,
  markIntegrityError: <T extends Error>(err: T): T => err,
}));

vi.mock('../../src/utils/retry.js', () => ({
  withRetry: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

import {
  OFFICIAL_GITHUB_MCP_ASSETS,
  OFFICIAL_GITHUB_MCP_REMOTE_URL_ENV,
  OFFICIAL_GITHUB_MCP_TOOL_NAME,
  OFFICIAL_GITHUB_MCP_VERSION,
  officialGithubMcpAssetUrl,
  resolveOfficialGithubMcpRemoteUrl,
  resolveOfficialGithubMcpServer,
} from '../../src/mcp/official-github.js';

function stubLogger() {
  const messages: string[] = [];
  return {
    messages,
    logger: {
      warn: (msg: string) => void messages.push(msg),
      info: (_msg: string) => {},
    },
  };
}

const tempDirs: string[] = [];
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'official-gh-mcp-'));
  tempDirs.push(dir);
  return dir;
}

const linuxAsset = OFFICIAL_GITHUB_MCP_ASSETS[
  'linux-x64'
] as (typeof OFFICIAL_GITHUB_MCP_ASSETS)[string];

describe('resolveOfficialGithubMcpServer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFind.mockReturnValue('');
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses an explicitly configured official remote endpoint with Bearer auth', async () => {
    const { messages, logger } = stubLogger();
    const result = await resolveOfficialGithubMcpServer('secret-token', logger, {
      env: { [OFFICIAL_GITHUB_MCP_REMOTE_URL_ENV]: 'https://api.githubcopilot.com/mcp/' },
    });

    expect(result).toEqual({
      name: 'github',
      type: 'remote',
      url: 'https://api.githubcopilot.com/mcp/',
      environment: { Authorization: 'Bearer secret-token' },
      managed: 'official-github',
    });
    expect(mockDownloadTool).not.toHaveBeenCalled();
    expect(messages).toHaveLength(0);
  });

  it('reads remote URL aliases and ignores blank values', () => {
    expect(resolveOfficialGithubMcpRemoteUrl({})).toBeNull();
    expect(
      resolveOfficialGithubMcpRemoteUrl({ [OFFICIAL_GITHUB_MCP_REMOTE_URL_ENV]: '   ' }),
    ).toBeNull();
    expect(
      resolveOfficialGithubMcpRemoteUrl({ OFFICIAL_GITHUB_MCP_URL: 'https://example.com/mcp' }),
    ).toBe('https://example.com/mcp');
  });

  it('returns null with a warning when the token is missing', async () => {
    const { messages, logger } = stubLogger();
    const result = await resolveOfficialGithubMcpServer('', logger, { env: {} });
    expect(result).toBeNull();
    expect(messages[0]).toContain('no GitHub token');
  });

  it('returns null with a warning on unsupported platforms', async () => {
    const { messages, logger } = stubLogger();
    const result = await resolveOfficialGithubMcpServer('token', logger, {
      env: {},
      platform: 'sunos',
      arch: 'x64',
    });
    expect(result).toBeNull();
    expect(messages[0]).toContain('does not support');
  });

  it('reuses a cached binary after verifying its pinned checksum', async () => {
    const dir = makeDir();
    const binaryPath = join(dir, linuxAsset.binaryName);
    writeFileSync(binaryPath, 'binary');
    mockFind.mockReturnValue(dir);
    mockVerifyChecksum.mockResolvedValue(true);
    const { messages, logger } = stubLogger();

    const result = await resolveOfficialGithubMcpServer('secret-token', logger, {
      env: {},
      platform: 'linux',
      arch: 'x64',
    });

    expect(mockFind).toHaveBeenCalledWith(
      OFFICIAL_GITHUB_MCP_TOOL_NAME,
      OFFICIAL_GITHUB_MCP_VERSION,
    );
    expect(mockVerifyChecksum).toHaveBeenCalledWith(binaryPath, linuxAsset.binarySha256);
    expect(mockDownloadTool).not.toHaveBeenCalled();
    expect(result).toEqual({
      name: 'github',
      type: 'local',
      command: [binaryPath, 'stdio'],
      environment: {
        GITHUB_TOKEN: 'secret-token',
        GITHUB_PERSONAL_ACCESS_TOKEN: 'secret-token',
      },
      managed: 'official-github',
    });
    expect(messages).toHaveLength(0);
  });

  it('skips a cached binary that fails integrity verification', async () => {
    const dir = makeDir();
    const binaryPath = join(dir, linuxAsset.binaryName);
    writeFileSync(binaryPath, 'tampered');
    mockFind.mockReturnValue(dir);
    mockVerifyChecksum.mockRejectedValue(new Error('Checksum mismatch'));
    const { messages, logger } = stubLogger();

    const result = await resolveOfficialGithubMcpServer('token', logger, {
      env: {},
      platform: 'linux',
      arch: 'x64',
    });

    expect(result).toBeNull();
    expect(messages[0]).toContain('failed integrity verification');
    expect(mockDownloadTool).not.toHaveBeenCalled();
  });

  it('downloads, verifies, extracts and caches the pinned release binary', async () => {
    const dir = makeDir();
    const cacheDir = makeDir();
    const binaryPath = join(cacheDir, linuxAsset.binaryName);
    writeFileSync(binaryPath, 'binary');
    mockDownloadTool.mockResolvedValue('/tmp/release.tar.gz');
    mockVerifyChecksum.mockResolvedValue(true);
    mockExtractTar.mockResolvedValue(dir);
    mockCacheDir.mockResolvedValue(cacheDir);
    const { messages, logger } = stubLogger();

    const result = await resolveOfficialGithubMcpServer('token', logger, {
      env: {},
      platform: 'linux',
      arch: 'x64',
    });

    expect(mockDownloadTool).toHaveBeenCalledWith(
      officialGithubMcpAssetUrl(linuxAsset.archiveName),
    );
    expect(mockExtractTar).toHaveBeenCalledWith('/tmp/release.tar.gz');
    expect(mockCacheDir).toHaveBeenCalledWith(
      dir,
      OFFICIAL_GITHUB_MCP_TOOL_NAME,
      OFFICIAL_GITHUB_MCP_VERSION,
    );
    expect(mockVerifyChecksum).toHaveBeenNthCalledWith(
      1,
      '/tmp/release.tar.gz',
      linuxAsset.archiveSha256,
    );
    expect(mockVerifyChecksum).toHaveBeenNthCalledWith(2, binaryPath, linuxAsset.binarySha256);
    expect(result?.command).toEqual([binaryPath, 'stdio']);
    expect(messages).toHaveLength(0);
  });

  it('uses zip extraction for Windows assets', async () => {
    const dir = makeDir();
    const cacheDir = makeDir();
    const winAsset = OFFICIAL_GITHUB_MCP_ASSETS['win32-x64'] as typeof linuxAsset;
    writeFileSync(join(cacheDir, winAsset.binaryName), 'binary');
    mockDownloadTool.mockResolvedValue('/tmp/release.zip');
    mockVerifyChecksum.mockResolvedValue(true);
    mockExtractZip.mockResolvedValue(dir);
    mockCacheDir.mockResolvedValue(cacheDir);

    const result = await resolveOfficialGithubMcpServer('token', stubLogger().logger, {
      env: {},
      platform: 'win32',
      arch: 'x64',
    });

    expect(mockExtractZip).toHaveBeenCalledWith('/tmp/release.zip');
    expect(mockExtractTar).not.toHaveBeenCalled();
    expect(result?.command?.[0]).toBe(join(cacheDir, winAsset.binaryName));
  });

  it('returns null with a warning when archive verification fails', async () => {
    mockDownloadTool.mockResolvedValue('/tmp/release.tar.gz');
    mockVerifyChecksum.mockRejectedValue(new Error('Checksum mismatch'));
    const { messages, logger } = stubLogger();

    const result = await resolveOfficialGithubMcpServer('token', logger, {
      env: {},
      platform: 'linux',
      arch: 'x64',
    });

    expect(result).toBeNull();
    expect(messages[0]).toContain('Failed to resolve official GitHub MCP server');
    expect(mockExtractTar).not.toHaveBeenCalled();
  });

  it('returns null with a warning when the download fails', async () => {
    mockDownloadTool.mockRejectedValue(new Error('network down'));
    const { messages, logger } = stubLogger();

    const result = await resolveOfficialGithubMcpServer('token', logger, {
      env: {},
      platform: 'linux',
      arch: 'x64',
    });

    expect(result).toBeNull();
    expect(messages[0]).toContain('network down');
  });
});
