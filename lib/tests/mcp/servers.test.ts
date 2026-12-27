import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LEGACY_GITHUB_MCP_PACKAGE,
  MCP_PACKAGE_VERSIONS,
  containsLegacyGithubMcpPackage,
  context7Server,
  findAllNpxPackageSpecs,
  findNpxPackageSpec,
  getDefaultMCPServers,
  githubMCPServer,
  isAllowedMcpPackage,
  isExactVersionShape,
  isPackageRunnerCommand,
  parseNpxPackageSpec,
  resetGithubMCPWarningForTesting,
  resetLegacyGithubMcpWarningForTesting,
  resolveMcpStrictPins,
  toV1ServerEntry,
  toV2ServerEntry,
  verifyMcpTarball,
  warnLegacyGithubMcpPackageOnce,
} from '../../src/mcp/servers.js';
import { MCPServerConfigSchema } from '../../src/types/schemas.js';
import { computeSha256 } from '../../src/utils/checksum.js';

const CONTEXT7_PACKAGE = '@upstash/context7-mcp';
const GITHUB_PACKAGE = '@modelcontextprotocol/server-github';

function stubLogger() {
  const messages: string[] = [];
  return {
    messages,
    logger: { warn: (msg: string) => void messages.push(msg) },
  };
}

describe('servers', () => {
  it('pins the context7 package to an exact version', () => {
    const command = context7Server().command ?? [];
    expect(command).toContain(`${CONTEXT7_PACKAGE}@${MCP_PACKAGE_VERSIONS[CONTEXT7_PACKAGE]}`);
    const spec = command.find((arg) => arg.startsWith(`${CONTEXT7_PACKAGE}@`));
    expect(spec).toMatch(/^@upstash\/context7-mcp@\d+\.\d+\.\d+$/);
  });

  it('pins the github package to an exact version', () => {
    const command = githubMCPServer('fake-token').command ?? [];
    expect(command).toContain(`${GITHUB_PACKAGE}@${MCP_PACKAGE_VERSIONS[GITHUB_PACKAGE]}`);
    const spec = command.find((arg) => arg.startsWith(`${GITHUB_PACKAGE}@`));
    expect(spec).toMatch(/^@modelcontextprotocol\/server-github@\d+\.\d+\.\d+$/);
  });

  it('draws the version strings from MCP_PACKAGE_VERSIONS', () => {
    expect(Object.keys(MCP_PACKAGE_VERSIONS)).toEqual(
      expect.arrayContaining([CONTEXT7_PACKAGE, GITHUB_PACKAGE]),
    );
    expect(MCP_PACKAGE_VERSIONS[CONTEXT7_PACKAGE]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(MCP_PACKAGE_VERSIONS[GITHUB_PACKAGE]).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('passes GITHUB_TOKEN via environment for the github server', () => {
    const config = githubMCPServer('super-secret-token');
    expect(config.environment?.GITHUB_TOKEN).toBe('super-secret-token');
  });

  it('uses the managed official GitHub server for defaults, not the archived package', () => {
    const servers = getDefaultMCPServers('default-token');
    const github = servers.find((s) => s.name === 'github');
    expect(github).toEqual({
      name: 'github',
      type: 'local',
      managed: 'official-github',
      environment: { GITHUB_TOKEN: 'default-token' },
    });
    expect(JSON.stringify(github)).not.toContain(LEGACY_GITHUB_MCP_PACKAGE);
    expect(
      servers.some((s) => (s.command ?? []).some((arg) => arg.includes(LEGACY_GITHUB_MCP_PACKAGE))),
    ).toBe(false);
  });

  it('omits the GitHub server from defaults without a token', () => {
    expect(getDefaultMCPServers('').map((s) => s.name)).toEqual(['context7']);
  });

  it('strips managed markers from user config and wire serializers', () => {
    const parsed = MCPServerConfigSchema.parse({
      name: 'spoofed',
      type: 'local',
      command: ['npx', '-y', `${CONTEXT7_PACKAGE}@3.2.5`],
      managed: 'official-github',
    });
    expect(parsed).not.toHaveProperty('managed');

    const config = getDefaultMCPServers('token').find((s) => s.name === 'github');
    expect(config).toBeDefined();
    expect(toV1ServerEntry(config as NonNullable<typeof config>)).not.toHaveProperty('managed');
    expect(toV2ServerEntry(config as NonNullable<typeof config>)).not.toHaveProperty('managed');
  });
});

describe('legacy GitHub MCP package deprecation', () => {
  it('detects explicit legacy package commands', () => {
    expect(
      containsLegacyGithubMcpPackage(['npx', '-y', `${LEGACY_GITHUB_MCP_PACKAGE}@2025.4.8`]),
    ).toBe(true);
    expect(containsLegacyGithubMcpPackage(['npx', '-y', `${CONTEXT7_PACKAGE}@3.2.5`])).toBe(false);
  });

  it('warns once when explicitly configured', () => {
    resetLegacyGithubMcpWarningForTesting();
    const { messages, logger } = stubLogger();
    warnLegacyGithubMcpPackageOnce(logger);
    warnLegacyGithubMcpPackageOnce(logger);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('deprecated/archived');
    expect(messages[0]).toContain(LEGACY_GITHUB_MCP_PACKAGE);
  });

  it('keeps the deprecated builder working for explicit legacy configs', () => {
    resetGithubMCPWarningForTesting();
    const config = githubMCPServer('token');
    expect(config.command?.[3]).toContain(LEGACY_GITHUB_MCP_PACKAGE);
    expect(config.environment?.GITHUB_TOKEN).toBe('token');
  });
});

describe('parseNpxPackageSpec', () => {
  it('parses scoped name@version pairs', () => {
    expect(parseNpxPackageSpec(`${CONTEXT7_PACKAGE}@3.2.5`)).toEqual({
      name: CONTEXT7_PACKAGE,
      version: '3.2.5',
    });
  });

  it('parses unscoped name@version pairs', () => {
    expect(parseNpxPackageSpec('some-pkg@1.0.0')).toEqual({
      name: 'some-pkg',
      version: '1.0.0',
    });
  });

  it('returns null for malformed or empty specs', () => {
    expect(parseNpxPackageSpec('')).toBeNull();
    expect(parseNpxPackageSpec('   ')).toBeNull();
    expect(parseNpxPackageSpec('@upstash/context7-mcp')).toBeNull();
    expect(parseNpxPackageSpec('some-pkg')).toBeNull();
    expect(parseNpxPackageSpec('@scope/pkg@')).toBeNull();
  });

  it('parses tags/ranges as versions (rejected later by the allowlist)', () => {
    expect(parseNpxPackageSpec(`${CONTEXT7_PACKAGE}@latest`)).toEqual({
      name: CONTEXT7_PACKAGE,
      version: 'latest',
    });
    expect(parseNpxPackageSpec(`${CONTEXT7_PACKAGE}@^3.2.5`)).toEqual({
      name: CONTEXT7_PACKAGE,
      version: '^3.2.5',
    });
  });
});

describe('findNpxPackageSpec', () => {
  it('finds the package spec in a typical npx command', () => {
    expect(findNpxPackageSpec(['npx', '-y', '--quiet', `${CONTEXT7_PACKAGE}@3.2.5`])).toEqual({
      name: CONTEXT7_PACKAGE,
      version: '3.2.5',
    });
  });

  it('skips flags and URLs instead of misidentifying them', () => {
    expect(
      findNpxPackageSpec([
        'npx',
        '-y',
        '--registry=https://example.com/@scope',
        'https://example.com/foo@1.2.3',
        `${GITHUB_PACKAGE}@2025.4.8`,
      ]),
    ).toEqual({ name: GITHUB_PACKAGE, version: '2025.4.8' });
  });

  it('returns null when no spec is present', () => {
    expect(findNpxPackageSpec(['npx', '-y', '--quiet'])).toBeNull();
    expect(findNpxPackageSpec([])).toBeNull();
  });
});

describe('findAllNpxPackageSpecs', () => {
  it('returns every spec so a second unpinned arg cannot hide', () => {
    expect(
      findAllNpxPackageSpecs(['npx', '-y', `${CONTEXT7_PACKAGE}@3.2.5`, 'evil-pkg@0.0.0']),
    ).toEqual([
      { name: CONTEXT7_PACKAGE, version: '3.2.5' },
      { name: 'evil-pkg', version: '0.0.0' },
    ]);
  });

  it('returns an empty array when no spec is present', () => {
    expect(findAllNpxPackageSpecs(['npx', '-y', '--quiet'])).toEqual([]);
    expect(findAllNpxPackageSpecs([])).toEqual([]);
  });
});

describe('isPackageRunnerCommand', () => {
  it('matches registry runners only', () => {
    expect(isPackageRunnerCommand(['npx', '-y', 'pkg@1.0.0'])).toBe(true);
    expect(isPackageRunnerCommand(['uvx', 'pkg@1.0.0'])).toBe(true);
    expect(isPackageRunnerCommand(['bunx', 'pkg@1.0.0'])).toBe(true);
    expect(isPackageRunnerCommand(['node', 'server.js'])).toBe(false);
    expect(isPackageRunnerCommand([])).toBe(false);
  });
});

describe('resolveMcpStrictPins', () => {
  it('is fail-open by default and honors the opt-in flag', () => {
    const prev = process.env.MCP_REQUIRE_PINNED;
    const prevInput = process.env.INPUT_MCP_REQUIRE_PINNED;
    try {
      // biome-ignore lint/performance/noDelete: test isolation requires removing the env var, not emptying it
      delete process.env.MCP_REQUIRE_PINNED;
      // biome-ignore lint/performance/noDelete: test isolation requires removing the env var, not emptying it
      delete process.env.INPUT_MCP_REQUIRE_PINNED;
      expect(resolveMcpStrictPins()).toBe(false);
      process.env.MCP_REQUIRE_PINNED = 'true';
      expect(resolveMcpStrictPins()).toBe(true);
    } finally {
      // biome-ignore lint/performance/noDelete: restore unset state so later tests see no leaked var
      if (prev === undefined) delete process.env.MCP_REQUIRE_PINNED;
      else process.env.MCP_REQUIRE_PINNED = prev;
      // biome-ignore lint/performance/noDelete: restore unset state so later tests see no leaked var
      if (prevInput === undefined) delete process.env.INPUT_MCP_REQUIRE_PINNED;
      else process.env.INPUT_MCP_REQUIRE_PINNED = prevInput;
    }
  });
});

describe('isExactVersionShape', () => {
  it('accepts exact pins including date versions', () => {
    expect(isExactVersionShape('3.2.5')).toBe(true);
    expect(isExactVersionShape('2025.4.8')).toBe(true);
  });

  it('rejects tags and ranges', () => {
    expect(isExactVersionShape('latest')).toBe(false);
    expect(isExactVersionShape('^1.2.3')).toBe(false);
    expect(isExactVersionShape('>=1.0')).toBe(false);
    expect(isExactVersionShape('')).toBe(false);
  });
});

describe('isAllowedMcpPackage', () => {
  it('returns true for pinned pairs without logging', () => {
    const { messages, logger } = stubLogger();
    expect(
      isAllowedMcpPackage(
        CONTEXT7_PACKAGE,
        MCP_PACKAGE_VERSIONS[CONTEXT7_PACKAGE] as string,
        logger,
      ),
    ).toBe(true);
    expect(messages).toHaveLength(0);
  });

  it('returns false with a warning for wrong versions', () => {
    const { messages, logger } = stubLogger();
    expect(isAllowedMcpPackage(CONTEXT7_PACKAGE, '0.0.0', logger)).toBe(false);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(CONTEXT7_PACKAGE);
  });

  it('returns false with a warning for unknown packages', () => {
    const { messages, logger } = stubLogger();
    expect(isAllowedMcpPackage('evil-pkg', '1.0.0', logger)).toBe(false);
    expect(messages).toHaveLength(1);
  });

  it('warns specifically about non-exact tags/ranges', () => {
    const { messages, logger } = stubLogger();
    expect(isAllowedMcpPackage(CONTEXT7_PACKAGE, 'latest', logger)).toBe(false);
    expect(messages[0]).toContain('not an exact pin');
  });

  it('stays silent without a logger (verdict only)', () => {
    expect(isAllowedMcpPackage(CONTEXT7_PACKAGE, '0.0.0')).toBe(false);
  });
});

describe('verifyMcpTarball', () => {
  it('returns false with a warning when no checksum is available', async () => {
    const { messages, logger } = stubLogger();
    await expect(verifyMcpTarball('/tmp/missing.tgz', null, false, logger)).resolves.toBe(false);
    expect(messages[0]).toContain('No checksum available');
  });

  it('returns false with a warning for malformed checksums', async () => {
    const { messages, logger } = stubLogger();
    await expect(verifyMcpTarball('/tmp/missing.tgz', 'not-a-hash', false, logger)).resolves.toBe(
      false,
    );
    expect(messages[0]).toContain('Malformed checksum');
  });

  it('verifies a matching tarball and reports mismatches fail-open', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-tarball-'));
    try {
      const file = join(dir, 'pkg.tgz');
      writeFileSync(file, 'tarball-bytes');
      const hash = await computeSha256(file);
      const { logger } = stubLogger();
      await expect(verifyMcpTarball(file, hash, false, logger)).resolves.toBe(true);

      const bad = stubLogger();
      await expect(verifyMcpTarball(file, '0'.repeat(64), false, bad.logger)).resolves.toBe(false);
      expect(bad.messages[0]).toContain('integrity check failed');

      await expect(verifyMcpTarball(file, '0'.repeat(64), true, logger)).rejects.toThrow(
        'Checksum mismatch',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
