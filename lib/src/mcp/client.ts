/**
 * MCP (Model Context Protocol) client for enriching prompts with
 * up-to-date documentation from external sources.
 *
 * Supports:
 * - Context7: Latest library/framework docs to reduce false positives
 * - GitHub MCP: Repository-aware context
 * - Custom local/remote MCP servers
 */

import * as core from '@actions/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type {
  MCPContextEntry,
  MCPQueryResult,
  MCPServerConfig,
  RemoteTransportMode,
} from '../types/index.js';
import { Logger } from '../utils/logger.js';
import { withRetry } from '../utils/retry.js';
import {
  dnsResolvesBlockedHost,
  isAllowedMcpLocalCommand,
  isSafeRemoteMcpUrl,
  resolveConfinedWorkingDir,
} from '../utils/safe-exec.js';
import { estimateTokens } from '../utils/token-estimate.js';
import { rankContextEntries } from './context-ranker.js';
import { resolveOfficialGithubMcpServer } from './official-github.js';
import {
  containsLegacyGithubMcpPackage,
  findAllNpxPackageSpecs,
  isAllowedMcpPackage,
  isPackageRunnerCommand,
  resolveMcpStrictPins,
  warnLegacyGithubMcpPackageOnce,
} from './servers.js';

/**
 * Default safe allowlist of environment variables forwarded to local MCP
 * subprocesses. Excludes credentials (GITHUB_TOKEN, API keys, etc.) and other
 * secrets by default. Includes common network/proxy, CI, and cross-platform
 * (Unix + Windows) runtime variables so locally spawned servers keep working
 * without leaking secrets. Per-server overrides are possible via `allowedEnv`.
 */
const DEFAULT_MCP_ALLOWED_ENV = [
  // Runtime path & shell
  'PATH',
  'HOME',
  'USER',
  'TMPDIR',
  'TEMP',
  'TMP',
  'NODE_PATH',
  'NODE_OPTIONS',
  'LANG',
  'LC_ALL',
  'SHELL',
  'TERM',
  // Network / proxy (needed for servers behind corporate proxies)
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
  // CI context (non-secret)
  'CI',
  'GITHUB_WORKSPACE',
  'GITHUB_REPOSITORY',
  // Windows-essential vars (user home / system dirs for spawned subprocesses)
  'USERPROFILE',
  'USERNAME',
  'SystemRoot',
  'SYSTEMROOT',
  'PATHEXT',
  'ComSpec',
  'APPDATA',
];

/**
 * Environment variable names that must never be forwarded to a local MCP
 * subprocess via `allowedEnv`. Local MCP servers execute third-party packages
 * that would receive these credentials verbatim.
 */
const BLOCKED_MCP_ENV_KEYS = new Set([
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITLAB_TOKEN',
  'GL_TOKEN',
  'CONTEXT7_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'AZURE_API_KEY',
  'AZURE_OPENAI_KEY',
  'OPENCODE_API_KEY',
  'LLM_API_KEY',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
]);

/**
 * Filter the parent process environment down to an allowlisted subset before
 * handing it to a local MCP subprocess.
 * Uses the server's `allowedEnv` when set — an explicit empty array forwards no
 * parent variables (the least-privilege option) — and otherwise falls back to
 * the built-in safe default. Keys must exactly match the environment variable
 * names and are case-sensitive on POSIX, so a warning is logged when a custom
 * `allowedEnv` key is not present in the parent environment (likely a typo).
 * The server's explicit `environment` vars are always merged on top afterward.
 *
 * SECURITY: `allowedEnv` entries naming credentials (e.g. `GITHUB_TOKEN`) are
 * forwarded only on explicit per-server opt-in and always log a warning —
 * forwarding runner secrets to third-party MCP packages via PR-editable config
 * hands tokens to attacker-influenced code. Prefer the pinned built-in
 * servers' explicit `environment` after operator review, and keep MCP disabled
 * by default in CI.
 * @param server - MCP server configuration
 * @returns A sanitized env object safe to pass to a subprocess
 */
function filterEnv(server: MCPServerConfig): Record<string, string> {
  const custom = server.allowedEnv !== undefined;
  const allowlist: readonly string[] = server.allowedEnv ?? DEFAULT_MCP_ALLOWED_ENV;
  const filtered: Record<string, string> = {};
  const logger = new Logger('MCPManager');
  for (const key of allowlist) {
    if (custom && BLOCKED_MCP_ENV_KEYS.has(key)) {
      logger.warn(
        `MCP server "${server.name}": allowedEnv key "${key}" looks like a credential — ` +
          'it will be visible to the third-party MCP subprocess. Prefer a minimally-privileged token.',
      );
    }
    const value = process.env[key];
    if (value !== undefined) {
      filtered[key] = value;
    } else if (custom) {
      logger.warn(
        `MCP server "${server.name}": allowedEnv key "${key}" is not set in the parent ` +
          'environment — check for typos or case mismatches (env var names are case-sensitive).',
      );
    }
  }
  return filtered;
}

// Re-exported so existing `import { RemoteTransportMode } from '../mcp/client.js'`
// call sites keep working; the canonical definition lives in `types/index.ts`.
export type { RemoteTransportMode } from '../types/index.js';

/**
 * Maximum characters allowed between the two tokens in a mismatch pattern.
 *
 * Bounds backtracking in `isStreamableHandshakeMismatch` against an error body
 * whose length is controlled by a remote server. Real handshake errors put the
 * two tokens within a few characters of each other, so 200 costs no detection
 * while removing a quadratic blow-up. Newlines are excluded: a genuine error
 * message stays on one line, and a huge multi-line body is then skipped by the
 * gap entirely.
 */
const MISMATCH_GAP_MAX = 200;

/**
 * Whether a Streamable HTTP handshake error looks like a protocol mismatch
 * (server speaks SSE-only) rather than an auth/outage failure. Only mismatch
 * signals may trigger the SSE fallback in `auto` mode; auth errors (401/403),
 * timeouts, and DNS failures fail fast so the real error is not masked and no
 * second full connect cycle is wasted.
 * @param err - Error thrown by the Streamable HTTP handshake attempt
 * @returns True when the error signals SSE-only (404/405/406, method-not-allowed, version mismatch)
 *
 * The three `A ... B` patterns are built with a bounded gap rather than a bare
 * `.*`. `raw` is derived from an HTTP error raised by a REMOTE MCP server, so
 * its length is not ours to bound. With `.*`, a body of repeated `unsupported`
 * with no trailing `streamable` backtracks quadratically: measured 15.8 s of
 * blocked event loop for a 256 KB body, against 47 ms bounded — a hostile or
 * compromised MCP server could wedge the process. The gap is capped at
 * `MISMATCH_GAP_MAX` characters, which is far more than any real handshake
 * error needs between the two tokens, so detection is unchanged.
 * @since NEXT
 */
export function isStreamableHandshakeMismatch(err: unknown): boolean {
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? '');
  const gap = `[^\\n]{0,${MISMATCH_GAP_MAX}}`;
  return (
    /\b(404|405|406)\b/i.test(raw) ||
    /method not allowed/i.test(raw) ||
    /not acceptable/i.test(raw) ||
    /version mismatch/i.test(raw) ||
    /protocol version/i.test(raw) ||
    new RegExp(`unsupported${gap}streamable`, 'i').test(raw) ||
    new RegExp(`streamable${gap}(version|unsupported|not support)`, 'i').test(raw) ||
    new RegExp(`not support${gap}streamable`, 'i').test(raw) ||
    /text\/event-stream/i.test(raw)
  );
}

/**
 * Resolve the effective remote transport mode for a server.
 * Per-server `remoteTransport` wins; otherwise the
 * `OPENCODE_MCP_REMOTE_TRANSPORT` env var acts as a global default;
 * otherwise `auto`. Unknown values degrade to `auto` (fail-open).
 * @param server - MCP server configuration
 * @returns Effective remote transport mode
 * @since NEXT
 */
export function resolveRemoteTransportMode(server: MCPServerConfig): RemoteTransportMode {
  if (
    server.remoteTransport === 'auto' ||
    server.remoteTransport === 'sse' ||
    server.remoteTransport === 'streamable-http'
  ) {
    return server.remoteTransport;
  }
  const env = process.env.OPENCODE_MCP_REMOTE_TRANSPORT?.toLowerCase().trim();
  if (env === 'auto' || env === 'sse' || env === 'streamable-http') {
    return env;
  }
  return 'auto';
}

/**
 * Client identity sent on the Streamable HTTP leg so Streamable-preferred
 * servers/gateways can route on explicit MCP identity headers.
 * Matches the `name` passed to `new Client({ name })` in `connectServer`.
 * @since NEXT
 */
export const MCP_CLIENT_NAME = 'opencode-ai-reviewer';

/**
 * Default method advertised via the `Mcp-Method` header on the Streamable
 * HTTP handshake leg. Static handshake-safe default (`initialize`).
 * @since NEXT
 */
export const MCP_HANDSHAKE_METHOD = 'initialize';

/**
 * Build Streamable HTTP headers by merging MCP identity headers
 * (`Mcp-Name` / `Mcp-Method`) over a base header map.
 * User-supplied keys always win on (case-insensitive) collision, and a fresh
 * object is returned per call so no mutable state leaks between the
 * Streamable/SSE retry legs.
 * @param server - MCP server configuration (provides the default `Mcp-Name`)
 * @param baseHeaders - Base headers (e.g. from `buildRemoteHeaders`)
 * @returns Fresh header map for the Streamable HTTP `requestInit`
 * @since NEXT
 */
export function buildStreamableHeaders(
  server: MCPServerConfig,
  baseHeaders: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...baseHeaders };
  const lowerKeys = new Set<string>();
  for (const k of Object.keys(headers)) {
    lowerKeys.add(k.toLowerCase());
  }
  if (!lowerKeys.has('mcp-name')) {
    headers['Mcp-Name'] = server.name || MCP_CLIENT_NAME;
  }
  if (!lowerKeys.has('mcp-method')) {
    headers['Mcp-Method'] = MCP_HANDSHAKE_METHOD;
  }
  return headers;
}

/**
 * Build HTTP headers forwarded to a remote MCP server from its explicit
 * `environment` map. No keys are forwarded beyond this allowlist-shaped
 * explicit map (privacy-safe; AI features stay optional).
 * @param server - MCP server configuration
 * @returns Header map for `requestInit`
 * @since NEXT
 */
export function buildRemoteHeaders(server: MCPServerConfig): Record<string, string> {
  const headers: Record<string, string> = {};
  if (server.environment) {
    for (const [key, value] of Object.entries(server.environment)) {
      if (value !== undefined) headers[key] = value;
    }
  }
  return headers;
}

/**
 * Ordered transport factories for a remote MCP server per its effective mode.
 * `auto` → `[streamable, sse]`; `streamable-http` → `[streamable]`;
 * `sse` → `[sse]`. Each factory builds a fresh `URL` and a fresh headers
 * object so no mutable state leaks between Streamable/SSE attempts or across
 * `withRetry` re-creations. Throws on invalid `url` (callers treat this as
 * fail-open and skip the server).
 * @param server - MCP server configuration (must have `url` for remote servers)
 * @param headers - HTTP headers applied to both transports via `requestInit`
 * @returns Ordered factories tried in sequence by `connectRemoteWithFallback`
 * @since NEXT
 */
export function createRemoteTransportFactories(
  server: MCPServerConfig,
  headers: Record<string, string>,
): Array<() => Transport> {
  // Validate eagerly so a malformed URL fails fast (fail-open at the caller).
  const rawUrl = server.url;
  if (!rawUrl) throw new Error(`Missing url for remote MCP server ${server.name}`);
  new URL(rawUrl);
  // NOTE: `StreamableHTTPClientTransport` is a static import from
  // `@modelcontextprotocol/sdk/client/streamableHttp.js` (SDK ^1.30.0 always
  // ships it), so no runtime `typeof` guard is needed — a missing export would
  // fail at module load, not per-connection.
  const sseFactory = (): Transport =>
    new SSEClientTransport(new URL(rawUrl), { requestInit: { headers: { ...headers } } });
  const streamableFactory = (): Transport =>
    new StreamableHTTPClientTransport(new URL(rawUrl), {
      // Streamable leg only: merge Mcp-Name/Mcp-Method identity headers so
      // Streamable-preferred gateways can route. The legacy SSE leg keeps
      // byte-identical headers. Fresh object per invocation (no shared state).
      requestInit: { headers: buildStreamableHeaders(server, headers) },
    });
  const mode = resolveRemoteTransportMode(server);
  if (mode === 'sse') return [sseFactory];
  if (mode === 'streamable-http') return [streamableFactory];
  return [streamableFactory, sseFactory];
}

/**
 * Per-call timeout (ms) bounding MCP listTools/callTool legs, which otherwise
 * hang unbounded (only the connect handshake had a timeout). Overridable per
 * server via `timeoutMs`.
 */
const MCP_CALL_TIMEOUT_MS = 30_000;

/**
 * Race an MCP SDK promise against a per-call timeout and an optional caller
 * AbortSignal so hangs are bounded and cancellation propagates.
 *
 * NOTE: timeout/abort only rejects the returned promise — the underlying MCP
 * SDK promise (`listTools`/`callTool` take no signal) is NOT cancelled and
 * keeps the transport busy until it settles. Callers should treat a timeout
 * as fail-open for that server rather than immediately starting a second
 * in-flight call on the same transport.
 * @param fn - Factory producing the SDK promise (invoked immediately).
 * @param timeoutMs - Per-call timeout in milliseconds.
 * @param signal - Optional caller AbortSignal.
 * @returns The SDK result.
 * @throws TimeoutError when the timeout fires, AbortError on cancellation.
 */
async function withMcpCallTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException('MCP call aborted by signal', 'AbortError');
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  try {
    return await new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => {
        reject(new DOMException(`MCP call timed out after ${timeoutMs}ms`, 'TimeoutError'));
      }, timeoutMs);
      if (signal) {
        onAbort = () => {
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new DOMException('MCP call aborted by signal', 'AbortError'),
          );
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      fn().then(resolve, reject);
    });
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Run an MCP SDK leg under per-call timeout + withRetry. `callTool` legs are
 * non-idempotent: callers must pass 429-only retryables with
 * `retryUnknownStatus:false` so mutations are never replayed on 5xx or
 * status-less SDK errors. `listTools` legs (idempotent reads) keep the
 * default retry policy.
 * @param fn - SDK call factory.
 * @param options - Timeout, signal, and retry tuning.
 * @param options.timeoutMs - Per-call timeout in milliseconds.
 * @param options.signal - Optional AbortSignal: aborts the SDK leg.
 * @param options.maxRetries - Handshake/call attempts before giving up.
 * @param options.baseDelayMs - Base delay between attempts in milliseconds.
 * @param options.retryableStatuses - HTTP statuses worth retrying.
 * @param options.retryUnknownStatus - Whether to retry status-less errors.
 * @returns The SDK result.
 */
async function withMcpRetry<T>(
  fn: () => Promise<T>,
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    maxRetries?: number;
    baseDelayMs?: number;
    retryableStatuses?: number[];
    retryUnknownStatus?: boolean;
  } = {},
): Promise<T> {
  const { timeoutMs = MCP_CALL_TIMEOUT_MS, signal, ...retryOpts } = options;
  return withRetry(() => withMcpCallTimeout(fn, timeoutMs, signal), {
    maxRetries: 3,
    baseDelayMs: 2000,
    ...retryOpts,
    signal,
  });
}

/**
 * Manages connections to MCP (Model Context Protocol) servers.
 * Supports local (stdio) and remote (Streamable HTTP with SSE fallback)
 * transports and provides unified methods for querying context and
 * library documentation.
 */
/**
 * Race a shared promise against a joiner's own cancellation signal.
 *
 * Used when a caller joins a refresh started by another caller: the shared
 * promise is bound to the original caller's signal, so without this a joiner
 * would fail whenever that original caller aborts, even if the joiner's own
 * work is fine.
 * @param promise - The shared in-flight promise.
 * @param signal - The joining caller's cancellation signal.
 * @returns The shared promise's value, or rejects if the joiner's signal aborts.
 */
function raceAgainstSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Build a cancellation error consistent with the SDK's own abort errors.
 * @param signal - The signal whose reason should be surfaced.
 * @returns An `AbortError`, carrying the signal's own reason when it is one.
 */
function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

/**
 * Default TTL (ms) for a cached Streamable HTTP tools-list.
 *
 * Parsed once at import as the *startup* default only. The live value is read
 * from the environment on every resolution (see `resolveToolsCacheTtl`) so an
 * operator can change it at runtime; this constant exists so the parsed-at-boot
 * value is available for logging and is never used as a floor -- see the note
 * in that function.
 * @since NEXT
 */
/**
 * How long a failed tools-list refresh is not retried, serving the stale list
 * meanwhile. Bounds the retry cost an unreachable MCP server imposes: without
 * it, every call re-pays `withMcpRetry` (3 attempts plus backoff).
 * @since NEXT
 */
const MCP_TOOLS_CACHE_RETRY_AFTER_MS = 30_000;

export const MCP_TOOLS_CACHE_TTL_MS = (() => {
  const raw = process.env.MCP_TOOLS_CACHE_TTL_MS;
  if (raw === undefined || raw.trim() === '') return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
})();

/**
 * Resolve the effective tools-list cache TTL for a server.
 *
 * Precedence: per-server `toolsCacheTtlMs` > the live `MCP_TOOLS_CACHE_TTL_MS`
 * env var > never-expire.
 *
 * The env var is read on every call rather than from the import-time constant,
 * so a TTL can be changed or switched off without re-importing the module.
 * Deliberately NOT falling back to `MCP_TOOLS_CACHE_TTL_MS`: doing so makes
 * that constant a sticky floor, so an operator who later sets the env to `0`,
 * to a negative value, or deletes it would silently keep getting the value
 * captured when the process started -- a TTL that cannot be turned off.
 *
 * Fail-open on an invalid per-server value: it falls back to the env default
 * rather than being honored, so a typo cannot produce an immediately-expiring
 * cache.
 * @param server - MCP server configuration.
 * @returns Effective TTL in milliseconds, or `Infinity` for never-expire.
 * @since NEXT
 */
export function resolveToolsCacheTtl(server: MCPServerConfig): number {
  const perServer = server.toolsCacheTtlMs;
  if (typeof perServer === 'number' && Number.isFinite(perServer) && perServer > 0) {
    return perServer;
  }
  const raw = process.env.MCP_TOOLS_CACHE_TTL_MS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return Number.POSITIVE_INFINITY;
}

/**
 * Manages connections to MCP (Model Context Protocol) servers.
 * Supports local (stdio) and remote (Streamable HTTP with SSE fallback)
 * transports and provides unified methods for querying context and
 * library documentation.
 */
export class MCPManager {
  private clients: Map<string, { client: Client; transport: Transport }> = new Map();
  private initialized = false;
  /** Cached tool lists, keyed by MCP server name. */
  private toolsCache: Map<string, Tool[]> = new Map();
  /** When each cached list was last successfully refreshed (epoch ms). */
  private toolsCacheAt: Map<string, number> = new Map();
  /**
   * When a tools-list refresh last FAILED (epoch ms), per server. Deliberately
   * separate from `toolsCacheAt`: that tracks the last *success*, and using it
   * for backoff would serve a healthy cache as stale merely because it was
   * refreshed recently.
   */
  private toolsCacheRetryAt: Map<string, number> = new Map();
  /** In-flight refreshes, so concurrent callers share one `listTools` call. */
  private toolsRefreshInFlight: Map<string, Promise<Tool[]>> = new Map();
  private logger = new Logger('MCPManager');

  /**
   * @param servers - Array of MCP server configurations to manage
   * @param baseDir - Optional checkout working directory that `server.cwd`
   * values are confined against. Falls back to `process.cwd()` when omitted.
   */
  constructor(
    private servers: MCPServerConfig[],
    private baseDir?: string,
  ) {}

  /**
   * Set (or clear) the checkout working directory used to confine
   * `server.cwd` values. Callers that check out the review target elsewhere
   * (engine `workingDirectory`) should set this so confinement uses the
   * checkout — not the host process cwd.
   * @param dir - Checkout working directory, or undefined to clear back to
   * the `process.cwd()` fallback.
   */
  setBaseDir(dir?: string): void {
    this.baseDir = dir;
  }

  /**
   * Report the MCP connection status for health/readiness probes.
   * @returns Whether initialization has been attempted, how many servers are
   * connected, and the total number of configured servers.
   */
  getStatus(): { initialized: boolean; connectedServers: number; totalServers: number } {
    return {
      initialized: this.initialized,
      connectedServers: this.clients.size,
      totalServers: this.servers.length,
    };
  }

  /**
   * Initialize all configured MCP servers.
   * @param signal - Optional AbortSignal to cancel connection attempts.
   * @param baseDir - Optional checkout working directory that `server.cwd`
   * values are confined against for this call. Falls back to the directory
   * set via `setBaseDir`/constructor, then to `process.cwd()` when unavailable.
   */
  async connect(signal?: AbortSignal, baseDir?: string): Promise<void> {
    if (this.initialized) return;
    if (this.servers.length === 0) {
      core.startGroup('MCP: No servers configured, skipping');
      core.endGroup();
      return;
    }

    core.startGroup(`MCP: Connecting to ${this.servers.length} server(s)`);

    const results = await Promise.allSettled(
      this.servers.map(async (configuredServer) => {
        let server = configuredServer;
        let trustedExecutables: ReadonlySet<string> | undefined;
        if (
          server.type === 'local' &&
          server.command &&
          containsLegacyGithubMcpPackage(server.command)
        ) {
          warnLegacyGithubMcpPackageOnce(this.logger);
        }
        if (server.managed === 'official-github') {
          const token =
            server.environment?.GITHUB_TOKEN ??
            server.environment?.GITHUB_PERSONAL_ACCESS_TOKEN ??
            '';
          let resolved: MCPServerConfig | null = null;
          try {
            resolved = await resolveOfficialGithubMcpServer(token, this.logger, { signal });
          } catch (err) {
            this.logger.warn(
              `MCP server "${server.name}": official GitHub MCP server resolution failed`,
              err,
            );
          }
          if (!resolved) {
            this.logger.warn(
              `Skipping MCP server "${server.name}": official GitHub MCP server unavailable`,
            );
            return Promise.resolve();
          }
          server = {
            ...resolved,
            name: server.name,
            ...(server.timeoutMs !== undefined ? { timeoutMs: server.timeoutMs } : {}),
            ...(server.allowedTools !== undefined ? { allowedTools: server.allowedTools } : {}),
            ...(server.toolsCacheTtlMs !== undefined
              ? { toolsCacheTtlMs: server.toolsCacheTtlMs }
              : {}),
            ...(server.allowedEnv !== undefined ? { allowedEnv: server.allowedEnv } : {}),
            ...(server.remoteTransport !== undefined
              ? { remoteTransport: server.remoteTransport }
              : {}),
            ...(server.disabled !== undefined ? { disabled: server.disabled } : {}),
          };
          if (resolved.type === 'local' && resolved.command?.[0]) {
            trustedExecutables = new Set([resolved.command[0]]);
          }
        }
        // SECURITY: `mcpServers` entries may come from PR-editable repo-file
        // config (untrusted). Local commands are constrained to a launcher
        // allowlist (no shells/paths) and remote URLs must pass the SSRF
        // policy; anything else is skipped without connecting.
        if (server.type === 'local' && server.command) {
          if (
            !isAllowedMcpLocalCommand(
              server.command,
              trustedExecutables ? { trustedExecutables } : undefined,
            )
          ) {
            this.logger.warn(
              `Skipping MCP server "${server.name}": local command launcher is not on the allowed list`,
            );
            return Promise.resolve();
          }
          // Supply-chain allowlist (fail-open WARN-ONLY by default, never
          // throws/blocks): every `name@version` spec in the vector is
          // checked (not just the first) and the verdict is ACTED on — a
          // `false` verdict logs a loud fail-open warning naming the
          // offending spec. The helper receives `this.logger` so its
          // specific detail (non-exact-pin vs pinned-is-X) is emitted
          // alongside the call-site context (server name).
          //
          // RESIDUAL RISK: warn-only means an unpinned package still reaches
          // connectServer and executes below. `verifyMcpTarball` is likewise
          // opt-in and not wired into this npx-spawn path (there is no
          // tarball artifact to verify — npx fetches directly). The
          // fail-closed launcher/name gate above (`isAllowedMcpLocalCommand`)
          // already blocks unknown package NAMES; this check covers exact
          // VERSION pins. Operators needing enforcement can opt in with
          // `MCP_REQUIRE_PINNED=true`, which skips (does not spawn)
          // servers with any unpinned spec.
          // Custom user configs that bypass the built-in factories are
          // covered here.
          try {
            const specs = findAllNpxPackageSpecs(server.command);
            if (specs.length > 0) {
              let allAllowed = true;
              for (const spec of specs) {
                const allowed = isAllowedMcpPackage(spec.name, spec.version, this.logger);
                if (!allowed) {
                  allAllowed = false;
                  this.logger.warn(
                    `MCP server "${server.name}": npx package "${spec.name}@${spec.version}" is NOT pinned ` +
                      '(warn-only allowlist, install continuing fail-open — verify the package before trusting its output)',
                  );
                }
              }
              if (!allAllowed && resolveMcpStrictPins()) {
                this.logger.warn(
                  `Skipping MCP server "${server.name}": unpinned package spec and MCP_REQUIRE_PINNED is enabled (opt-in strict mode)`,
                );
                return Promise.resolve();
              }
            } else if (isPackageRunnerCommand(server.command)) {
              this.logger.warn(
                `MCP server "${server.name}": no pinned npx package spec found in command — continuing fail-open`,
              );
              if (resolveMcpStrictPins()) {
                this.logger.warn(
                  `Skipping MCP server "${server.name}": no package spec and MCP_REQUIRE_PINNED is enabled (opt-in strict mode)`,
                );
                return Promise.resolve();
              }
            }
          } catch {
            // Allowlist check must never block installs.
          }
          const cmd = server.command;
          // SECURITY: `server.cwd` may come from PR-editable repo-file config
          // (untrusted). Confine it to the review checkout working directory
          // (per-call `baseDir` > stored `baseDir` > `process.cwd()` fallback)
          // and omit it (fail-open to the process default) when it escapes,
          // mirroring the workingDirectory and event-log resolvers.
          const cwdBase =
            typeof baseDir === 'string' && baseDir.trim() !== ''
              ? baseDir
              : typeof this.baseDir === 'string' && this.baseDir.trim() !== ''
                ? this.baseDir
                : process.cwd();
          const confinedCwd =
            typeof server.cwd === 'string' && server.cwd.trim() !== ''
              ? resolveConfinedWorkingDir(cwdBase, server.cwd)
              : null;
          if (typeof server.cwd === 'string' && server.cwd.trim() !== '' && confinedCwd === null) {
            this.logger.warn(
              `Skipping MCP server "${server.name}" cwd: value escapes the checkout`,
            );
          }
          return this.connectServer(
            server,
            () =>
              new StdioClientTransport({
                command: cmd[0],
                args: cmd.slice(1),
                env: { ...filterEnv(server), ...server.environment } as Record<string, string>,
                // @since NEXT: pin the subprocess working directory when configured
                // (fail-open: omit when absent/blank so the process default applies).
                ...(confinedCwd !== null ? { cwd: confinedCwd } : {}),
              }),
            undefined,
            signal,
          );
        }
        if (server.type === 'remote' && server.url) {
          if (!isSafeRemoteMcpUrl(server.url)) {
            this.logger.warn(
              `Skipping MCP server "${server.name}": remote URL failed the SSRF policy (https-only, no internal hosts)`,
            );
            return Promise.resolve();
          }
          // DNS-rebinding guard (issue #546): refuse hostnames that resolve
          // to internal addresses even though the literal hostname is clean.
          try {
            const remoteHost = new URL(server.url).hostname;
            if (await dnsResolvesBlockedHost(remoteHost)) {
              this.logger.warn(
                `Skipping MCP server "${server.name}": hostname resolves to a blocked internal address`,
              );
              return Promise.resolve();
            }
          } catch {
            this.logger.warn(`Skipping MCP server "${server.name}": unparsable remote URL`);
            return Promise.resolve();
          }
          const headers = buildRemoteHeaders(server);
          return this.connectRemoteWithFallback(server, headers, signal);
        }
        return Promise.resolve();
      }),
    );

    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.warn('MCP connection failed', result.reason);
      }
    }

    this.initialized = true;
    core.endGroup();
  }

  /**
   * Connect to a remote MCP server trying Streamable HTTP first with SSE
   * fallback (in `auto` mode). Fallback fires only on protocol-mismatch
   * signals (404/405/406, method-not-allowed, version mismatch); auth
   * failures, timeouts, and DNS errors fail fast so the real error is not
   * masked. The first handshake runs with no retries (single attempt) so
   * `auto` fallback costs ~one handshake; the fallback leg keeps the normal
   * retry budget. Any transport error is fail-open: it is logged and review
   * continues without MCP enrichment from that server.
   * @param server - Configuration for the remote MCP server to connect to
   * @param headers - HTTP headers applied to both transports via `requestInit`
   * @param signal - Optional AbortSignal: aborts the handshake and cancels retries mid-flight.
   * @since NEXT
   */
  private async connectRemoteWithFallback(
    server: MCPServerConfig,
    headers: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<void> {
    let factories: Array<() => Transport>;
    try {
      factories = createRemoteTransportFactories(server, headers);
    } catch (err) {
      this.logger.warn(`Failed to create remote transport for ${server.name}`, err);
      return;
    }
    for (let i = 0; i < factories.length; i++) {
      const factory = factories[i];
      if (factory === undefined) continue;
      // Scope retries across the fallback: the first leg is a single
      // handshake attempt (no retry amplification); later legs keep the
      // standard budget. Single-factory modes always use the default budget.
      // NOTE: withRetry treats maxRetries as total attempts, so a single
      // attempt is { maxRetries: 1 } — { maxRetries: 0 } would run zero
      // attempts and throw undefined.
      const retryOpts = factories.length > 1 && i === 0 ? { maxRetries: 1 } : undefined;
      const err = await this.connectServer(server, factory, retryOpts, signal);
      if (err === null) return;
      if (i < factories.length - 1) {
        if (!isStreamableHandshakeMismatch(err)) {
          // Fail fast: auth/outage/timeout — connectServer already logged the
          // underlying error at warn level; do not mask it with an SSE retry.
          return;
        }
        this.logger.warn(
          `MCP server "${server.name}": Streamable HTTP handshake failed (${err instanceof Error ? err.message : String(err)}), falling back to SSE`,
        );
      }
    }
  }

  /**
   * Connect to a single MCP server with retry and timeout support.
   * Creates the transport, initializes the client, and caches available tools.
   * @param server - Configuration for the MCP server to connect to
   * @param createTransport - Factory function that creates the transport for this server
   * @param retryOpts - Optional retry-budget override for the handshake
   * (used to scope retries across Streamable→SSE fallback). Defaults to
   * `{ maxRetries: 3, baseDelayMs: 2000 }`.
   * @param retryOpts.maxRetries - Handshake attempts before giving up.
   * @param retryOpts.baseDelayMs - Base delay between attempts in milliseconds.
   * @param signal - Optional AbortSignal: aborts the handshake and the
   * post-handshake listTools leg, and cancels retries mid-flight.
   * @returns Null on success, otherwise the connection error (fail-open; already logged)
   */
  private async connectServer(
    server: MCPServerConfig,
    createTransport: () => Transport,
    retryOpts?: { maxRetries?: number; baseDelayMs?: number },
    signal?: AbortSignal,
  ): Promise<Error | null> {
    const result: { client?: Client; transport?: Transport } = {};
    let lastError: Error | null = null;
    try {
      await withRetry(
        async () => {
          if (signal?.aborted) {
            throw signal.reason instanceof Error
              ? signal.reason
              : new DOMException('MCP connect aborted by signal', 'AbortError');
          }
          if (result.transport) {
            try {
              await result.transport.close();
            } catch {
              /* ignore */
            }
          }

          const newTransport = createTransport();
          result.transport = newTransport;

          const clientInstance = new Client({ name: 'opencode-ai-reviewer', version: '1.0.0' });

          const connectionTimeout = server.timeoutMs ?? 5000;
          let timedOut = false;
          let connectTimer: ReturnType<typeof setTimeout> | null = null;
          const connectPromise = clientInstance.connect(newTransport);
          const onOuterAbort = () => {
            timedOut = true;
            connectPromise.catch(() => {});
            Promise.resolve(newTransport.close()).catch(() => {});
          };
          if (signal) signal.addEventListener('abort', onOuterAbort, { once: true });
          try {
            await Promise.race([
              connectPromise,
              new Promise<never>((_, reject) => {
                connectTimer = setTimeout(() => {
                  timedOut = true;
                  connectPromise.catch(() => {});
                  reject(new Error(`Connection timed out after ${connectionTimeout}ms`));
                }, connectionTimeout);
              }),
              ...(signal
                ? [
                    new Promise<never>((_, reject) => {
                      if (signal.aborted) {
                        reject(
                          signal.reason instanceof Error
                            ? signal.reason
                            : new DOMException('MCP connect aborted by signal', 'AbortError'),
                        );
                      } else {
                        signal.addEventListener(
                          'abort',
                          () =>
                            reject(
                              signal.reason instanceof Error
                                ? signal.reason
                                : new DOMException('MCP connect aborted by signal', 'AbortError'),
                            ),
                          { once: true },
                        );
                      }
                    }),
                  ]
                : []),
            ]).finally(() => {
              if (connectTimer !== null) clearTimeout(connectTimer);
              if (timedOut) {
                Promise.resolve(newTransport.close()).catch(() => {});
              }
            });
          } finally {
            if (signal) signal.removeEventListener('abort', onOuterAbort);
          }

          result.client = clientInstance;
          this.clients.set(server.name, { client: clientInstance, transport: newTransport });
        },
        {
          maxRetries: retryOpts?.maxRetries ?? 3,
          baseDelayMs: retryOpts?.baseDelayMs ?? 2000,
          signal,
        },
      );

      const rc = result.client;
      if (rc) {
        const tools = await withMcpRetry(() => rc.listTools(), {
          maxRetries: 3,
          baseDelayMs: 2000,
          timeoutMs: server.timeoutMs ?? MCP_CALL_TIMEOUT_MS,
          signal,
        });
        this.logger.info(`${server.name}: ${tools.tools.length} tools available`);
        this.toolsCache.set(server.name, tools.tools);
      }
      if (this.clients.has(server.name)) return null;
      return lastError ?? new Error(`Failed to connect to ${server.name}`);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err ?? 'Unknown error'));
      this.logger.warn(`Failed to connect to ${server.name}`, err);
      this.clients.delete(server.name);
      if (result.client) {
        try {
          await result.client.close();
        } catch (err) {
          this.logger.debug(`MCP client close failed for ${server.name}`, err);
        }
      }
      if (result.transport) {
        try {
          await result.transport.close();
        } catch (err) {
          this.logger.debug(`MCP transport close failed for ${server.name}`, err);
        }
      }
      return lastError;
    }
  }

  /**
   * Refresh the cached tools-list for a server.
   *
   * Concurrent callers share a single in-flight `listTools` call. The shared
   * promise is bound to the *first* caller's signal, so a caller that joins an
   * existing refresh must not inherit that signal's cancellation -- otherwise
   * one caller's abort would fail an unrelated concurrent caller. Joining
   * callers therefore race the shared promise against their own signal.
   * @param name - MCP server name.
   * @param client - Connected client for that server.
   * @param server - Server configuration (timeout).
   * @param signal - Caller-owned cancellation signal.
   * @returns The refreshed tool list.
   */
  private async refreshToolsList(
    name: string,
    client: Client,
    server: MCPServerConfig,
    signal?: AbortSignal,
  ): Promise<Tool[]> {
    const existing = this.toolsRefreshInFlight.get(name);
    if (existing) {
      return signal ? raceAgainstSignal(existing, signal) : existing;
    }
    const pending = (async (): Promise<Tool[]> => {
      const tools = await withMcpRetry(() => client.listTools(), {
        timeoutMs: server.timeoutMs ?? MCP_CALL_TIMEOUT_MS,
        signal,
      });
      this.toolsCache.set(name, tools.tools);
      this.toolsCacheAt.set(name, Date.now());
      this.toolsCacheRetryAt.delete(name);
      return tools.tools;
    })();
    this.toolsRefreshInFlight.set(name, pending);
    try {
      return await pending;
    } finally {
      if (this.toolsRefreshInFlight.get(name) === pending) {
        this.toolsRefreshInFlight.delete(name);
      }
    }
  }

  /**
   * Get the cached tools-list for a server, refreshing it when stale.
   *
   * Within the TTL the cached list is returned with no request. Past the TTL a
   * single refresh is attempted; on failure the stale list is returned
   * (fail-open) after stamping a bounded retry-at, so an unreachable server
   * backs off instead of paying the full retry ladder on every call.
   *
   * A stale list is a correctness concern, not a security one: `allowedPatterns`
   * is re-read and re-applied on every call, so narrowing `allowedTools` takes
   * effect immediately regardless of how old the cached list is.
   * @param name - MCP server name.
   * @param client - Connected client for that server.
   * @param server - Server configuration.
   * @param signal - Caller-owned cancellation signal.
   * @returns The tool list to use for this call.
   */
  private async getToolsList(
    name: string,
    client: Client,
    server: MCPServerConfig,
    signal?: AbortSignal,
  ): Promise<Tool[]> {
    const cached = this.toolsCache.get(name);
    const cachedAt = this.toolsCacheAt.get(name);
    const ttl = resolveToolsCacheTtl(server);
    const age = cachedAt === undefined ? Number.POSITIVE_INFINITY : Date.now() - cachedAt;
    if (cached && age < ttl) return cached;
    if (!cached) {
      // Cold miss (or post-disconnect): no stale list exists, so failures —
      // including cancellation — propagate to the caller (fail-open upstream).
      return this.refreshToolsList(name, client, server, signal);
    }
    const retryAt = this.toolsCacheRetryAt.get(name);
    if (retryAt !== undefined && Date.now() < retryAt) {
      // A recent refresh already failed; serve stale rather than re-paying the
      // retry ladder on every call.
      return cached;
    }
    // TTL expired: single refresh, stale fallback on failure (fail-open).
    try {
      return await this.refreshToolsList(name, client, server, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      this.toolsCacheRetryAt.set(name, Date.now() + MCP_TOOLS_CACHE_RETRY_AFTER_MS);
      this.logger.warn(
        `MCP tools-list refresh failed for ${name}, using stale cache and retrying after ` +
          `${MCP_TOOLS_CACHE_RETRY_AFTER_MS}ms`,
        err,
      );
      return cached;
    }
  }

  /**
   * Query all MCP servers for context relevant to the given query.
   * Partial failures are surfaced via `errors` on the result so callers can
   * log/metric the degradation instead of silently receiving fewer entries.
   * @param query - The search query to retrieve context for
   * @param maxTokens - Maximum token budget for the returned context
   * @param signal - Optional AbortSignal to cancel the query mid-flight
   * @returns Aggregated context entries from all MCP servers within the token budget
   */
  async queryContext(
    query: string,
    maxTokens = 4000,
    signal?: AbortSignal,
  ): Promise<MCPQueryResult> {
    const entries: MCPContextEntry[] = [];

    if (!this.initialized) {
      return { entries: [], totalTokens: 0 };
    }

    const serverNames = [...this.clients].map(([name]) => name);
    const errors: string[] = [];
    const results = await Promise.allSettled(
      [...this.clients].map(async ([name, { client }]) => {
        let toolsList = this.toolsCache.get(name);
        if (!toolsList) {
          const serverTimeout =
            this.servers.find((s) => s.name === name)?.timeoutMs ?? MCP_CALL_TIMEOUT_MS;
          const tools = await withMcpRetry(() => client.listTools(), {
            timeoutMs: serverTimeout,
            signal,
          });
          toolsList = tools.tools;
          this.toolsCache.set(name, toolsList);
          this.toolsCacheAt.set(name, Date.now());
        }
        const serverConfig = this.servers.find((s) => s.name === name);
        const allowedPatterns = serverConfig?.allowedTools ?? ['resolve', 'search'];
        const searchTool = toolsList.find((t) =>
          allowedPatterns.some((p) => isAllowedTool(t.name, p)),
        );

        if (searchTool) {
          const result = await withMcpRetry(
            () =>
              client.callTool({
                name: searchTool.name,
                arguments: { query, maxTokens: String(maxTokens / this.clients.size) },
              }),
            {
              maxRetries: 3,
              baseDelayMs: 2000,
              // callTool is non-idempotent: never replay on 5xx or
              // status-less SDK errors, only on 429.
              retryableStatuses: [429],
              retryUnknownStatus: false,
              timeoutMs: serverConfig?.timeoutMs ?? MCP_CALL_TIMEOUT_MS,
              signal,
            },
          );

          const text = extractTextFromResult(result);
          if (text) {
            entries.push({
              source: name,
              content: text,
              relevance: 0.8,
            });
          }
        } else {
          this.logger.warn(
            `No allowed tool found for server ${name}. Allowed patterns: ${allowedPatterns.join(', ')}`,
          );
        }
      }),
    );

    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result.status === 'rejected') {
        const server = serverNames[i] ?? 'unknown';
        const detail =
          result.reason instanceof Error ? result.reason.message : String(result.reason);
        this.logger.warn(
          `MCP query failed on server ${server} (${i + 1}/${results.length})`,
          result.reason,
        );
        errors.push(`${server}: ${detail}`);
      }
    }

    // Cancellation must propagate: without this, an abort becomes per-server
    // warnings in errors[] and the caller sees partial results instead of
    // observing cancellation.
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException('MCP query aborted by signal', 'AbortError');
    }

    // Module 2 — Jev semantic re-rank (opt-in via JEV_ENABLED): score
    // entries for relevance to the query so the same token budget keeps the
    // most relevant context. Fail-open — disabled or unavailable Jev returns
    // entries unchanged, preserving existing order and behavior exactly.
    // rankContextEntries already returns relevance-desc order (and the
    // fail-open path returns the input, which carries uniform heuristic
    // relevance here), so trim directly against the same budget.
    const rankedEntries = await rankContextEntries(entries, query, {
      logger: this.logger,
      signal,
    });

    // Trim to token budget (entries arrive highest-relevance-first)
    const trimmed = trimToTokenBudget(rankedEntries, maxTokens);
    return errors.length > 0 ? { ...trimmed, errors } : trimmed;
  }

  /**
   * Get context specifically for library documentation.
   * Useful for resolving false positives caused by API changes.
   * @param libraries - List of library names to fetch documentation for
   * @param signal - Optional AbortSignal to cancel the fetch mid-flight
   * @returns Concatenated markdown documentation for all requested libraries
   */
  async getLibraryDocs(libraries: string[], signal?: AbortSignal): Promise<string> {
    const context7Client = this.clients.get('context7');
    if (!context7Client) return '';

    const results = await Promise.allSettled(
      libraries.map(async (lib) => {
        const serverConfig = this.servers.find((s) => s.name === 'context7');
        const toolsList = await this.getToolsList(
          'context7',
          context7Client.client,
          serverConfig ?? { name: 'context7', type: 'remote' },
          signal,
        );
        const allowedPatterns = serverConfig?.allowedTools ?? ['resolve', 'search'];
        const resolveTool = toolsList.find((t) =>
          allowedPatterns.some((p) => isAllowedTool(t.name, p)),
        );

        if (resolveTool) {
          const result = await withMcpRetry(
            () =>
              context7Client.client.callTool({
                name: resolveTool.name,
                arguments: { libraryName: lib },
              }),
            {
              maxRetries: 3,
              baseDelayMs: 2000,
              // callTool is non-idempotent: never replay on 5xx or
              // status-less SDK errors, only on 429.
              retryableStatuses: [429],
              retryUnknownStatus: false,
              timeoutMs: serverConfig?.timeoutMs ?? MCP_CALL_TIMEOUT_MS,
              signal,
            },
          );

          const text = extractTextFromResult(result);
          if (text) {
            return `### ${lib}\n${text}`;
          }
        } else {
          this.logger.warn(
            `No allowed tool found for server context7. Allowed patterns: ${allowedPatterns.join(', ')}`,
          );
        }
        return '';
      }),
    );

    const sections: string[] = [];
    const errors: string[] = [];
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      if (result.status === 'fulfilled' && result.value) {
        sections.push(result.value);
      } else if (result.status === 'rejected') {
        const lib = libraries[i] ?? 'unknown';
        const detail =
          result.reason instanceof Error ? result.reason.message : String(result.reason);
        errors.push(`${lib}: ${detail}`);
      }
    }
    if (errors.length > 0) {
      this.logger.warn(
        `MCP getLibraryDocs partial failure: ${errors.length}/${results.length} libraries failed`,
        errors.join('; '),
      );
    }

    // Propagate cancellation instead of returning partial docs on abort.
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException('MCP query aborted by signal', 'AbortError');
    }

    return sections.join('\n\n');
  }

  /**
   * Clean up all MCP connections.
   * @param signal - Optional AbortSignal: when aborted, closes are attempted
   * fire-and-forget (no 5s wait) so no transport is orphaned.
   */
  async disconnect(signal?: AbortSignal): Promise<void> {
    const disconnectTimeoutMs = 5_000;
    for (const [name, { client, transport }] of this.clients) {
      // On abort, do NOT break out of the loop (that would orphan the
      // remaining transports and leak stdio child processes / sockets).
      // Instead fire-and-forget the close without waiting and continue.
      if (signal?.aborted) {
        Promise.resolve(client.close()).catch(() => {});
        Promise.resolve(transport.close()).catch(() => {});
        continue;
      }
      try {
        const closePromise = (async () => {
          await client.close();
          await transport.close();
        })();
        closePromise.catch(() => {});
        let disconnectTimer: ReturnType<typeof setTimeout> | null = null;
        await Promise.race([
          closePromise,
          new Promise<void>((_, reject) => {
            disconnectTimer = setTimeout(
              () => reject(new Error(`MCP client close timed out for ${name}`)),
              disconnectTimeoutMs,
            );
          }),
        ]).finally(() => {
          if (disconnectTimer !== null) clearTimeout(disconnectTimer);
        });
        this.logger.info(`Disconnected from ${name}`);
      } catch (err) {
        try {
          await transport.close();
        } catch (closeErr) {
          this.logger.debug(`MCP transport close failed during disconnect for ${name}`, closeErr);
        }
        this.logger.warn(`MCP disconnect error for ${name}`, err);
      }
    }
    this.clients.clear();
    this.toolsCache.clear();
    this.initialized = false;
  }
}

/**
 * Check whether an MCP tool name matches an allowlist pattern using exact
 * match or anchored-prefix semantics. A pattern matches when the tool name
 * equals it exactly or starts with the pattern followed by a namespace
 * separator (`:`, `-`, `_`, `.`, `/`), e.g. pattern `resolve` matches
 * `resolve`, `resolve:lib`, `resolve-library`, `resolve_library`,
 * `resolve.docs`, and `resolve/docs` — but NOT `my-resolve-tool`.
 * Substring matching (`includes`) is intentionally avoided to prevent
 * authorization over-grant. Matching is case-sensitive; empty patterns or
 * tool names never match.
 * @param toolName - Full MCP tool name (e.g. `resolve-library-documents`).
 * @param pattern - Allowlist pattern (e.g. `resolve`).
 * @returns True when the tool name matches the pattern.
 */
export function isAllowedTool(toolName: string, pattern: string): boolean {
  // Empty patterns or tool names never match (fail closed on misconfiguration).
  if (!pattern || !toolName) return false;
  if (toolName === pattern) return true;
  return (
    toolName.startsWith(`${pattern}:`) ||
    toolName.startsWith(`${pattern}-`) ||
    toolName.startsWith(`${pattern}_`) ||
    toolName.startsWith(`${pattern}.`) ||
    toolName.startsWith(`${pattern}/`)
  );
}

// ─── Helpers ──────────────────────────────────────────────

/**
 * Extract text content from an MCP tool call result.
 * Filters for content items with type 'text'.
 * @param result - The raw result object from an MCP tool call
 * @returns Concatenated text content filtered from result items with type 'text'
 */
function extractTextFromResult(result: unknown): string {
  if (!result) return '';
  // MCP tool results have a `content` array
  const r = result as { content?: Array<{ type: string; text?: string }> };
  if (!Array.isArray(r.content)) return '';

  let out = '';
  let first = true;
  for (const c of r.content) {
    if (c.type === 'text' && c.text) {
      if (!first) out += '\n';
      out += c.text;
      first = false;
    }
  }
  return out;
}

/**
 * Trim context entries to fit within a token budget.
 * Entries are processed in order (highest relevance first)
 * and truncated if needed to stay within budget.
 * @param entries - Context entries sorted by relevance to be trimmed
 * @param maxTokens - Maximum token budget for the returned result
 * @returns Trimmed context entries and total tokens used, within the token budget
 */
function trimToTokenBudget(entries: MCPContextEntry[], maxTokens: number): MCPQueryResult {
  let total = 0;
  const trimmed: MCPContextEntry[] = [];

  for (const entry of entries) {
    const tokens = estimateTokens(entry.content);
    if (total + tokens > maxTokens) {
      // Truncate this entry to fit
      const remaining = maxTokens - total;
      if (remaining > 100) {
        trimmed.push({
          ...entry,
          content: entry.content.slice(0, remaining * 4),
        });
        total = maxTokens;
      }
      break;
    }
    trimmed.push(entry);
    total += tokens;
  }

  return { entries: trimmed, totalTokens: total };
}
