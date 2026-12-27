/**
 * Resolver for the official GitHub MCP server (`github/github-mcp-server`).
 *
 * The legacy `@modelcontextprotocol/server-github` npm package is archived, so
 * the default GitHub MCP server is resolved from a pinned official release
 * binary verified against repository-pinned SHA-256 digests, or from an
 * explicitly configured official remote endpoint.
 *
 * Resolution is lazy (called from `MCPManager.connect()`) so disabled MCP
 * configuration performs no network fetch. Failures warn and return null so
 * the caller can skip only the GitHub server and continue the review.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as tc from '@actions/tool-cache';
import type { MCPServerConfig } from '../types/index.js';
import { markIntegrityError, verifyChecksum } from '../utils/checksum.js';
import { withRetry } from '../utils/retry.js';

/** Pinned official GitHub MCP server release version. @since NEXT */
export const OFFICIAL_GITHUB_MCP_VERSION = '2.4.2';

/** Pinned official GitHub MCP server release tag. @since NEXT */
export const OFFICIAL_GITHUB_MCP_TAG = `v${OFFICIAL_GITHUB_MCP_VERSION}`;

/** Tool-cache key for the verified official GitHub MCP server binary. @since NEXT */
export const OFFICIAL_GITHUB_MCP_TOOL_NAME = 'github-mcp-server';

/** Environment variable for opting into the official remote MCP endpoint. @since NEXT */
export const OFFICIAL_GITHUB_MCP_REMOTE_URL_ENV = 'GITHUB_MCP_REMOTE_URL';

/** Documented official remote MCP endpoint (used when explicitly configured). @since NEXT */
export const OFFICIAL_GITHUB_MCP_REMOTE_ENDPOINT = 'https://api.githubcopilot.com/mcp/';

const REMOTE_URL_ENV_ALIASES = [
  OFFICIAL_GITHUB_MCP_REMOTE_URL_ENV,
  'OFFICIAL_GITHUB_MCP_URL',
  'GITHUB_MCP_SERVER_URL',
] as const;

const DOWNLOAD_TIMEOUT_MS = 120_000;

/** Pinned asset metadata for one platform/arch combination. @since NEXT */
export interface OfficialGithubMcpAsset {
  /** Release asset file name. */
  archiveName: string;
  /** Archive kind used by `@actions/tool-cache` extraction. */
  archiveType: 'tar.gz' | 'zip';
  /** Repository-pinned SHA-256 of the release archive. */
  archiveSha256: string;
  /** Executable name inside the extracted archive. */
  binaryName: string;
  /** Repository-pinned SHA-256 of the extracted executable. */
  binarySha256: string;
}

/**
 * Pinned release assets and repository-controlled digests for v2.4.2,
 * keyed by `${platform}-${arch}` (`process.platform` / `process.arch`).
 * @since NEXT
 */
export const OFFICIAL_GITHUB_MCP_ASSETS: Readonly<Record<string, OfficialGithubMcpAsset>> = {
  'linux-x64': {
    archiveName: 'github-mcp-server_Linux_x86_64.tar.gz',
    archiveType: 'tar.gz',
    archiveSha256: '47a084424b711175ab45c596722d8c1c0bbbde0d23002c02702d7fdf1c67da9c',
    binaryName: 'github-mcp-server',
    binarySha256: '7793d8823bf1e96d18add0b4136b8e5ac21d1282e76ad8685852f1d418af50de',
  },
  'linux-arm64': {
    archiveName: 'github-mcp-server_Linux_arm64.tar.gz',
    archiveType: 'tar.gz',
    archiveSha256: '612118fc5c876ff6fdfee377584f482bdb95f352a502fa5821a72a3ade4b7908',
    binaryName: 'github-mcp-server',
    binarySha256: 'f35712fe17aeafdf2ef1e6b03822b130cb155dbaa01364dd57b7af0891a2a3e3',
  },
  'linux-ia32': {
    archiveName: 'github-mcp-server_Linux_i386.tar.gz',
    archiveType: 'tar.gz',
    archiveSha256: '79c3901be79511afafc20db40050e4473cad1bbc85119bb9f5dffc4f6e10a6f1',
    binaryName: 'github-mcp-server',
    binarySha256: '0f83209001b1957a19277d9b3fbcf6eedc9bbc6b61ff935b9ea3a0a616e77404',
  },
  'darwin-x64': {
    archiveName: 'github-mcp-server_Darwin_x86_64.tar.gz',
    archiveType: 'tar.gz',
    archiveSha256: '5a9c30f66709142f0d571b3d2268baa8630a845d2f624f1abe69528b226f616a',
    binaryName: 'github-mcp-server',
    binarySha256: '2bb3049ddd5df3c58a4e2a837517e9561008b687acd287bb0773b6d0dc8dc2c4',
  },
  'darwin-arm64': {
    archiveName: 'github-mcp-server_Darwin_arm64.tar.gz',
    archiveType: 'tar.gz',
    archiveSha256: '9b509de207b0992df283f57aa5bf59eae3e78acc61d7c2e26c0929f865933108',
    binaryName: 'github-mcp-server',
    binarySha256: 'e59685ca860faa1d7ccd1bb4848855088da5cfdc87cab3bf2e64575f2cf46e7f',
  },
  'win32-x64': {
    archiveName: 'github-mcp-server_Windows_x86_64.zip',
    archiveType: 'zip',
    archiveSha256: '56b1fdcaa3a1cb6b596a8ca22a37e5d597846553ad9b7f551eada6651ad63aa0',
    binaryName: 'github-mcp-server.exe',
    binarySha256: '45b2c613d9dc1fc333973b7e89808c983d892e344891b50b205a34de4965d5bf',
  },
  'win32-arm64': {
    archiveName: 'github-mcp-server_Windows_arm64.zip',
    archiveType: 'zip',
    archiveSha256: '817947c80317a0d8668a7528c2bc4a0cf4c422aa378b598ae4caa7c22ee25c15',
    binaryName: 'github-mcp-server.exe',
    binarySha256: 'a059fb9de8e329affac4d85036ef0e031301b02b4ebecd03f20ad58a759b01bf',
  },
  'win32-ia32': {
    archiveName: 'github-mcp-server_Windows_i386.zip',
    archiveType: 'zip',
    archiveSha256: 'e4a566f3ce9b4cefac475a35287418f93312676e8a2776baf81e9d1f8038f918',
    binaryName: 'github-mcp-server.exe',
    binarySha256: 'ddb3e0fe526fb47b3eb3b4fae82790b13c762f3d320e8a745b8f6f9f0c589fa7',
  },
};

/** Minimal logger shape used by the resolver. @since NEXT */
export interface OfficialGithubMcpLogger {
  /**
   * Emit a warning message.
   * @param message - Human-readable warning text.
   * @returns Nothing.
   */
  warn(message: string): void;
  /**
   * Emit an informational message (optional).
   * @param message - Human-readable info text.
   * @returns Nothing.
   */
  info?(message: string): void;
}

/** Optional overrides for {@link resolveOfficialGithubMcpServer}. @since NEXT */
export interface ResolveOfficialGithubMcpOptions {
  /** Cancellation signal for download/retry loops. */
  signal?: AbortSignal;
  /** Platform override (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Architecture override (defaults to `process.arch`). */
  arch?: string;
  /** Environment override (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
}

const fallbackLogger: OfficialGithubMcpLogger = {
  warn: (message: string) => {
    process.stderr.write(`[MCPManager] ${message}\n`);
  },
};

/**
 * Build the release asset download URL for a pinned archive asset.
 * @param archiveName - Release asset file name.
 * @returns The GitHub release download URL.
 * @since NEXT
 */
export function officialGithubMcpAssetUrl(archiveName: string): string {
  return `https://github.com/github/github-mcp-server/releases/download/${OFFICIAL_GITHUB_MCP_TAG}/${archiveName}`;
}

/**
 * Read an explicitly configured official remote MCP endpoint from the
 * environment. Returns null when not configured.
 * @param env - Environment map to inspect (defaults to `process.env`).
 * @returns The configured remote URL, or null.
 * @since NEXT
 */
export function resolveOfficialGithubMcpRemoteUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  for (const key of REMOTE_URL_ENV_ALIASES) {
    const value = env[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const err = new Error('Official GitHub MCP server resolution aborted');
  err.name = 'AbortError';
  return err;
}

async function downloadWithTimeout(
  url: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw abortError(signal);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  const guards: Array<Promise<never>> = [
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Official GitHub MCP server download timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }),
  ];
  if (signal) {
    guards.push(
      new Promise<never>((_, reject) => {
        onAbort = () => reject(abortError(signal));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    );
  }
  try {
    return await Promise.race([tc.downloadTool(url), ...guards]);
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function buildLocalConfig(binaryPath: string, token: string): MCPServerConfig {
  return {
    name: 'github',
    type: 'local',
    command: [binaryPath, 'stdio'],
    environment: {
      GITHUB_TOKEN: token,
      GITHUB_PERSONAL_ACCESS_TOKEN: token,
    },
    managed: 'official-github',
  };
}

/**
 * Resolve and verify the official GitHub MCP server configuration.
 *
 * Resolution order:
 * 1. An explicitly configured official remote endpoint environment variable
 *    (`GITHUB_MCP_REMOTE_URL`) → remote config with Bearer auth.
 * 2. A cached verified binary for the pinned release.
 * 3. Download the pinned release archive, verify its repository-pinned
 *    SHA-256, extract the executable, verify its pinned SHA-256, and cache it.
 *
 * Any failure (unsupported platform, missing token, download/checksum
 * failure) logs a warning and returns null so the caller can skip the GitHub
 * MCP server and keep the review running.
 * @param token - GitHub token for the server environment or remote auth header.
 * @param logger - Optional logger for warnings (defaults to stderr fallback).
 * @param options - Optional platform/arch/env/signal overrides.
 * @returns A resolved official GitHub MCP server config, or null on failure.
 * @since NEXT
 */
export async function resolveOfficialGithubMcpServer(
  token: string,
  logger?: OfficialGithubMcpLogger,
  options: ResolveOfficialGithubMcpOptions = {},
): Promise<MCPServerConfig | null> {
  const log = logger ?? fallbackLogger;
  try {
    const remoteUrl = resolveOfficialGithubMcpRemoteUrl(options.env ?? process.env);
    if (remoteUrl) {
      if (token.trim() === '') {
        log.warn(
          'Official GitHub MCP server skipped: no GitHub token available for remote endpoint',
        );
        return null;
      }
      return {
        name: 'github',
        type: 'remote',
        url: remoteUrl,
        environment: { Authorization: `Bearer ${token}` },
        managed: 'official-github',
      };
    }

    if (token.trim() === '') {
      log.warn('Official GitHub MCP server skipped: no GitHub token available');
      return null;
    }

    const platform = options.platform ?? process.platform;
    const arch = options.arch ?? process.arch;
    const asset = OFFICIAL_GITHUB_MCP_ASSETS[`${platform}-${arch}`];
    if (!asset) {
      log.warn(
        `Official GitHub MCP server does not support ${platform}/${arch} — skipping GitHub MCP enrichment`,
      );
      return null;
    }

    const cachedDir = tc.find(OFFICIAL_GITHUB_MCP_TOOL_NAME, OFFICIAL_GITHUB_MCP_VERSION);
    if (cachedDir) {
      const cachedBinary = path.join(cachedDir, asset.binaryName);
      if (fs.existsSync(cachedBinary)) {
        try {
          await verifyChecksum(cachedBinary, asset.binarySha256);
          if (platform !== 'win32') fs.chmodSync(cachedBinary, 0o755);
          log.info?.(`Using cached official GitHub MCP server ${OFFICIAL_GITHUB_MCP_VERSION}`);
          return buildLocalConfig(cachedBinary, token);
        } catch (err) {
          log.warn(
            `Cached official GitHub MCP server failed integrity verification (${err instanceof Error ? err.message : String(err)}) — skipping GitHub MCP enrichment`,
          );
          return null;
        }
      }
    }

    const downloadUrl = officialGithubMcpAssetUrl(asset.archiveName);
    const cachedBinary = await withRetry(
      async () => {
        const archivePath = await downloadWithTimeout(
          downloadUrl,
          DOWNLOAD_TIMEOUT_MS,
          options.signal,
        );
        try {
          await verifyChecksum(archivePath, asset.archiveSha256);
        } catch (err) {
          throw markIntegrityError(
            err instanceof Error ? err : new Error(String(err ?? 'Checksum verification failed')),
          );
        }
        const extractedDir =
          asset.archiveType === 'zip'
            ? await tc.extractZip(archivePath)
            : await tc.extractTar(archivePath);
        const cacheDir = await tc.cacheDir(
          extractedDir,
          OFFICIAL_GITHUB_MCP_TOOL_NAME,
          OFFICIAL_GITHUB_MCP_VERSION,
        );
        const binaryPath = path.join(cacheDir, asset.binaryName);
        if (!fs.existsSync(binaryPath)) {
          throw new Error(`Official GitHub MCP server binary missing after extraction`);
        }
        try {
          await verifyChecksum(binaryPath, asset.binarySha256);
        } catch (err) {
          throw markIntegrityError(
            err instanceof Error ? err : new Error(String(err ?? 'Checksum verification failed')),
          );
        }
        if (platform !== 'win32') fs.chmodSync(binaryPath, 0o755);
        return binaryPath;
      },
      {
        signal: options.signal,
        maxRetries: 3,
        baseDelayMs: 2000,
        operationName: 'official-github-mcp',
      },
    );

    return buildLocalConfig(cachedBinary, token);
  } catch (err) {
    log.warn(
      `Failed to resolve official GitHub MCP server (${err instanceof Error ? err.message : String(err)}) — skipping GitHub MCP enrichment`,
    );
    return null;
  }
}
