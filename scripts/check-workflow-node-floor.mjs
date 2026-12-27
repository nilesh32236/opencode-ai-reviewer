#!/usr/bin/env node
// Guard workflow engine-floor annotations against drift from
// MINIMUM_NODE_VERSION and package.json engines.node.
//
// WHY THIS EXISTS. Contributors read the `engine floor Node >=x.y.z` comments
// on `actions/setup-node` lines in `.github/workflows/*.yml`. Those comments are
// prose and drift silently when the floor is bumped in code. This check compares
// the TypeScript constant, package.json engines.node, and every parsed workflow
// annotation, failing only on genuine mismatches. Workflows without a
// recognizable annotation are skipped with a notice (fail-open) so unrelated
// workflow formatting never breaks CI.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const repoRoot = join(dirname(scriptPath), '..');

const FLOOR_MENTION_RE = /engine\s+floor/i;
const FLOOR_ANNOTATION_RE = /engine\s+floor\s*:?\s*Node\s*>=\s*v?(\d+)\.(\d+)\.(\d+)/i;

/** Parse a leading `major.minor.patch` out of a version string. */
function parseVersion(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? '').trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    text: `${match[1]}.${match[2]}.${match[3]}`,
  };
}

/** True when two parsed version tuples have identical major.minor.patch. */
function sameVersion(a, b) {
  return a.major === b.major && a.minor === b.minor && a.patch === b.patch;
}

/**
 * Compare MINIMUM_NODE_VERSION, package.json engines.node, and workflow
 * annotations. Logs every mismatch and notice; returns `{ ok, mismatches,
 * notices }` without exiting so callers/tests can inspect the result.
 *
 * @param {{ root?: string, fs?: object, write?: (line: string) => void } | string} [options]
 * @param {object} [maybeFs] Filesystem overrides when `options` is a root string.
 * @returns {{ ok: boolean, mismatches: string[], notices: string[] }}
 */
export function checkWorkflowNodeFloorAnnotations(options = {}, maybeFs = undefined) {
  const opts = typeof options === 'string' ? { root: options, fs: maybeFs } : (options ?? {});
  const root = opts.root ?? repoRoot;
  const fsImpl = { existsSync, readdirSync, readFileSync, ...(opts.fs ?? {}) };
  const write = opts.write ?? ((line) => process.stderr.write(`${line}\n`));

  const mismatches = [];
  const notices = [];

  const notice = (message) => {
    notices.push(message);
    write(`notice: ${message}`);
  };
  const mismatch = (message) => {
    mismatches.push(message);
    write(`mismatch: ${message}`);
  };

  const versionFile = join(root, 'lib', 'src', 'utils', 'version.ts');
  if (!fsImpl.existsSync(versionFile)) {
    notice(`missing ${relative(root, versionFile)}; skipping workflow node-floor check`);
    return { ok: true, mismatches, notices };
  }

  const versionSource = fsImpl.readFileSync(versionFile, 'utf8');
  const constantMatch =
    /\bconst\s+MINIMUM_NODE_VERSION\s*(?::\s*string\s*)?=\s*['"`]([^'"`]+)['"`]/.exec(
      versionSource,
    );
  const expected = constantMatch ? parseVersion(constantMatch[1]) : null;
  if (!expected) {
    notice(
      `could not parse MINIMUM_NODE_VERSION from ${relative(root, versionFile)}; ` +
        'skipping workflow node-floor check',
    );
    return { ok: true, mismatches, notices };
  }

  const packageFile = join(root, 'package.json');
  if (!fsImpl.existsSync(packageFile)) {
    notice('missing package.json; skipping engines.node comparison');
  } else {
    try {
      const pkg = JSON.parse(fsImpl.readFileSync(packageFile, 'utf8'));
      const rawEngine = String(pkg.engines?.node ?? '').trim();
      const parsedEngine = parseVersion(rawEngine.replace(/^[^0-9]*/, ''));
      if (!parsedEngine) {
        notice('package.json engines.node has no parseable floor; skipping engines comparison');
      } else if (!sameVersion(parsedEngine, expected)) {
        mismatch(
          `package.json engines.node declares ${rawEngine || parsedEngine.text} ` +
            `(actual ${parsedEngine.text}), expected MINIMUM_NODE_VERSION ${expected.text}`,
        );
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      notice(`could not parse package.json (${reason}); skipping engines comparison`);
    }
  }

  const workflowsDir = join(root, '.github', 'workflows');
  if (!fsImpl.existsSync(workflowsDir)) {
    notice('.github/workflows directory not found; no workflow annotations checked');
  } else {
    let entries = [];
    try {
      entries = fsImpl.readdirSync(workflowsDir);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      notice(`could not read .github/workflows (${reason}); skipping workflow annotations`);
    }

    const files = entries
      .filter((name) => typeof name === 'string' && /\.ya?ml$/i.test(name))
      .sort();
    if (files.length === 0) {
      notice('.github/workflows contains no YAML files; no workflow annotations checked');
    }

    for (const name of files) {
      const relPath = join('.github', 'workflows', name);
      let contents;
      try {
        contents = fsImpl.readFileSync(join(workflowsDir, name), 'utf8');
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        notice(`could not read ${relPath} (${reason}); skipping`);
        continue;
      }

      const lines = contents.split(/\r?\n/);
      let parsedForFile = 0;
      let hadUnparseableNotice = false;
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (!FLOOR_MENTION_RE.test(line)) continue;
        const match = FLOOR_ANNOTATION_RE.exec(line);
        if (!match) {
          hadUnparseableNotice = true;
          notice(`${relPath}:${i + 1} has an unparseable engine floor annotation; skipping`);
          continue;
        }
        parsedForFile += 1;
        const actual = {
          major: Number(match[1]),
          minor: Number(match[2]),
          patch: Number(match[3]),
          text: `${match[1]}.${match[2]}.${match[3]}`,
        };
        if (!sameVersion(actual, expected)) {
          mismatch(
            `${relPath}:${i + 1} declares engine floor Node >=${actual.text} ` +
              `(actual ${actual.text}), expected MINIMUM_NODE_VERSION ${expected.text}`,
          );
        }
      }
      if (parsedForFile === 0 && !hadUnparseableNotice) {
        notice(`${relPath} has no recognizable engine floor annotation; skipping`);
      }
    }
  }

  if (mismatches.length > 0) {
    const label = mismatches.length === 1 ? 'mismatch' : 'mismatches';
    write(
      `Node floor drift detected: ${mismatches.length} ${label}. ` +
        'Update the workflow annotations, package.json, or MINIMUM_NODE_VERSION so they agree.',
    );
  }

  return { ok: mismatches.length === 0, mismatches, notices };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(scriptPath)) {
  const result = checkWorkflowNodeFloorAnnotations();
  process.exit(result.ok ? 0 : 1);
}
