import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ExecutionConfigError,
  WorkdirError,
  loadWorkdirPolicy,
  resolveContainedWorkdir,
  validateAgyCliBin,
} from '../src/policy/index.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('resolveContainedWorkdir permits default root, nested subdir, and allowlisted extra root', () => {
  const base = makeTempDir('ca-workdir-ok-');
  const rootA = path.join(base, 'repo-a');
  const nestedA = path.join(rootA, 'packages', 'app');
  const rootB = path.join(base, 'repo-b');
  const outside = path.join(base, 'repo-a2'); // prefix-collision trap!

  try {
    fs.mkdirSync(nestedA, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const policy = loadWorkdirPolicy(
      {
        THE_ASSISTANT_WORKDIR: rootA,
        THE_ASSISTANT_ALLOWED_WORKDIRS: `${rootB}`,
      },
      { requireDefaultWorkdir: true },
    );

    const realA = fs.realpathSync(rootA);
    const realNestedA = fs.realpathSync(nestedA);
    const realB = fs.realpathSync(rootB);

    assert.equal(resolveContainedWorkdir(undefined, policy), realA);
    assert.equal(resolveContainedWorkdir('packages/app', policy), realNestedA);
    assert.equal(resolveContainedWorkdir(rootB, policy), realB);

    // Prefix collision (/repo-a vs /repo-a2) must be rejected fail-closed.
    assert.throws(
      () => resolveContainedWorkdir(outside, policy),
      (err: unknown) => err instanceof WorkdirError && err.code === 'WORKDIR_OUTSIDE_ALLOWLIST',
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('resolveContainedWorkdir blocks missing config, traversal segments, and escaping symlinks/junctions', () => {
  const base = makeTempDir('ca-workdir-sec-');
  const root = path.join(base, 'allowed');
  const nested = path.join(root, 'sub');
  const outside = path.join(base, 'outside');
  const escapeLink = path.join(root, 'escape-link');
  const regularFile = path.join(root, 'file.txt');

  try {
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(regularFile, 'hi', 'utf8');

    // Missing THE_ASSISTANT_WORKDIR fails closed.
    assert.throws(
      () => loadWorkdirPolicy({}, { requireDefaultWorkdir: true }),
      (err: unknown) => err instanceof WorkdirError && err.code === 'MISSING_WORKDIR_CONFIG',
    );
    const emptyPolicy = loadWorkdirPolicy({});
    assert.throws(
      () => resolveContainedWorkdir(root, emptyPolicy),
      (err: unknown) => err instanceof WorkdirError && err.code === 'MISSING_WORKDIR_CONFIG',
    );

    const policy = loadWorkdirPolicy({ THE_ASSISTANT_WORKDIR: root }, { requireDefaultWorkdir: true });

    // Path traversal segments must be blocked.
    for (const bad of ['..', '../outside', 'sub/../../outside', `sub\\..\\..\\outside`, 'ok\0bad']) {
      assert.throws(
        () => resolveContainedWorkdir(bad, policy),
        (err: unknown) => err instanceof WorkdirError && err.code === 'WORKDIR_TRAVERSAL_BLOCKED',
        `Expected traversal block for "${bad}"`,
      );
    }

    // Regular file is rejected as non-directory.
    assert.throws(
      () => resolveContainedWorkdir(regularFile, policy),
      (err: unknown) => err instanceof WorkdirError && err.code === 'WORKDIR_NOT_DIRECTORY',
    );

    // Non-existent path fails closed.
    assert.throws(
      () => resolveContainedWorkdir('does-not-exist', policy),
      (err: unknown) => err instanceof WorkdirError && err.code === 'WORKDIR_NOT_FOUND',
    );

    // Symlink / Windows junction escaping allowlist must be blocked via realpath containment.
    fs.symlinkSync(outside, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(
      () => resolveContainedWorkdir('escape-link', policy),
      (err: unknown) => err instanceof WorkdirError && err.code === 'WORKDIR_OUTSIDE_ALLOWLIST',
    );
  } finally {
    try {
      fs.unlinkSync(escapeLink);
    } catch {
      // Ignore if already removed or not created.
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('validateAgyCliBin fails closed on missing, metacharacters, placeholders, or nonexistent paths', () => {
  assert.equal(validateAgyCliBin(undefined, { required: false }), null);
  assert.throws(
    () => validateAgyCliBin('', { required: true }),
    (err: unknown) => err instanceof ExecutionConfigError && err.code === 'MISSING_ENV',
  );

  for (const bad of ['agy;whoami', 'agy && calc', 'agy --mode auto', 'REPLACE_WITH_BIN', 'bin$(id)']) {
    assert.throws(
      () => validateAgyCliBin(bad, { required: true }),
      (err: unknown) => err instanceof ExecutionConfigError && err.code === 'INVALID_AGY_CLI_BIN',
      `Expected INVALID_AGY_CLI_BIN for "${bad}"`,
    );
  }

  const missingPath = path.join(os.tmpdir(), 'definitely-missing-agy-binary-99999');
  assert.throws(
    () => validateAgyCliBin(missingPath, { required: true, checkExists: true }),
    (err: unknown) => err instanceof ExecutionConfigError && err.code === 'INVALID_AGY_CLI_BIN',
  );

  // Directory is not a runnable binary file.
  assert.throws(
    () => validateAgyCliBin(os.tmpdir(), { required: true, checkExists: true }),
    (err: unknown) => err instanceof ExecutionConfigError && err.code === 'INVALID_AGY_CLI_BIN',
  );

  // Existing Node executable passes checkExists.
  assert.equal(validateAgyCliBin(process.execPath, { required: true, checkExists: true }), process.execPath);
});
