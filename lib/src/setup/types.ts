/**
 * Result status of a single setup validation check.
 */
export type SetupCheckStatus = 'pass' | 'fail' | 'skip';

/**
 * Result of a single setup validation check.
 */
export interface SetupCheck {
  /** Human-readable name of the check (e.g. "Secrets", "Permissions"). */
  name: string;
  /** Whether the check passed, failed, or was skipped. */
  status: SetupCheckStatus;
  /** Short actionable summary of the result. */
  message: string;
  /** Optional detailed context (e.g. error output, versions found). */
  details?: string;
  /** Wall-clock time the check took in milliseconds. */
  durationMs?: number;
}

/**
 * Aggregate result of a full setup validation run.
 */
export interface SetupResult {
  /** Individual check results, in execution order. */
  checks: SetupCheck[];
  /** Overall status: 'pass' when every check passed, 'fail' otherwise. */
  overall: 'pass' | 'fail';
  /** Unix timestamp (ms) when the run completed. */
  timestamp: number;
  /** Total wall-clock time of the run in milliseconds. */
  durationMs: number;
}

/**
 * Options for the setup validation engine.
 */
export interface SetupEngineOptions {
  /** Working directory for config loading and path validation (default: process.cwd()). */
  workingDirectory?: string;
  /** Platform identifier ('github' or 'gitlab'). Defaults to 'github'. */
  platform?: 'github' | 'gitlab';
  /** GitHub token used for the permissions probe. Defaults to GITHUB_TOKEN/INPUT_GITHUB_TOKEN. */
  githubToken?: string;
  /** Repository in owner/repo format, used for the permissions probe. */
  repo?: string;
  /** GitHub API base URL (default: https://api.github.com). */
  apiBaseUrl?: string;
  /** Models to probe for connectivity. Defaults to the configured reviewModel. */
  probeModels?: string[];
  /**
   * When true, probes every distinct configured model
   * (review, fix, audit, etc.) instead of only the review model.
   */
  probeAllModels?: boolean;
  /** Minimum acceptable OpenCode CLI version (default: '1.1.1'). */
  minimumOpenCodeVersion?: string;
  /** OpenCode CLI version to install when missing (default: 'latest'). */
  opencodeVersion?: string;
  /**
   * Fail closed when a freshly downloaded OpenCode CLI cannot be
   * checksum-verified. Maps to the `require_opencode_checksum` action input.
   * Fail-closed by default (unset enforces); set explicitly to false for
   * warn-and-continue. A PATH binary is accepted only when its on-disk sha256
   * matches the build-time attestation (see `readAttestedDigest` in
   * `opencode.ts`); a tool-cache binary still fails closed because its
   * `.checksum` is self-recorded, not independently verified.
   */
  requireChecksum?: boolean;
  /**
   * Persist the verified OpenCode CLI tool-cache directory across workflow
   * runs with `@actions/cache` (default: true). Guarded to GitHub Actions with
   * cache service env vars; any cache failure falls back to a fresh download.
   * @since NEXT
   */
  cacheOpencodeCli?: boolean;
  /** Per-model connectivity probe timeout in milliseconds (default: 30000). */
  probeTimeoutMs?: number;
  /** Optional caller-owned deadline/cancellation signal for setup probes. */
  signal?: AbortSignal;
  /**
   * Explicit override of `config.toolchain.enforceNodeFloor` for the Node
   * runtime floor check. When true, a runtime below the minimum floor fails
   * closed; default (false / unset) is warn-only and fail-open.
   * @since NEXT
   */
  enforceNodeFloor?: boolean;
}
