import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('Khmer24 runtime installer publication', () => {
  let root: string;
  let runtime: string;
  let scripts: string;
  let bin: string;
  const writeExecutable = (file: string, body: string) => fs.writeFileSync(file, body, {mode: 0o700});

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'k24-installer-'));
    runtime = path.join(root, 'data', 'k24_runtime');
    scripts = path.join(root, 'scripts', 'camoufox');
    bin = path.join(root, 'bin');
    fs.mkdirSync(scripts, {recursive: true});
    fs.mkdirSync(bin);
    for (const file of ['install-khmer24-runtime.sh', 'k24-bootstrap.py', 'k24-requirements.txt']) {
      fs.copyFileSync(path.join(process.cwd(), 'scripts', 'camoufox', file), path.join(scripts, file));
    }
    writeExecutable(path.join(bin, 'uname'), '#!/bin/sh\nprintf "Darwin\\n"\n');
    // CI runs the macOS installer fixture on Linux using the equivalent BSD lock.
    if (process.platform !== 'darwin') {
      writeExecutable(path.join(bin, 'lockf'), '#!/bin/sh\nexec flock -n "$3"\n');
    }
    writeExecutable(path.join(bin, 'fake-venv-python'), `#!/bin/sh
if [ "$1" = '-c' ]; then exit 0; fi
if [ "$1" = '-' ]; then cat >/dev/null; exit 0; fi
if [ "$1" = '-m' ] && [ "$2" = pip ]; then
  if [ "$3" = install ] && [ "\${FAIL_PIP_INSTALL:-0}" != 0 ]; then exit 6; fi
  if [ "$3" = check ] && [ -e "$FIXTURE_RUNTIME/.broken-dependencies" ]; then exit 10; fi
  if [ "$3" = check ] && [ -e "$FIXTURE_RUNTIME/venv/.obsolete-package" ]; then exit 10; fi
  if [ "$3" = install ]; then rm -f "$FIXTURE_RUNTIME/.broken-dependencies"; fi
  exit 0
fi
if [ "$1" != '-m' ]; then shift; fi
case "$3" in
  set)
    [ "\${FAIL_FETCH:-0}" = 0 ] || exit 7
    mkdir -p "$FIXTURE_RUNTIME/cache/browsers/official/158.0.1-beta.41-9038f86d"
    ;;
  version)
    [ "\${FAIL_VERSION:-0}" = 0 ] || exit 8
    printf '158.0.1-beta.41 9038f86d666c\\n'
    ;;
  *) exit 9 ;;
esac
`);
    writeExecutable(path.join(bin, 'python3.14'), `#!/bin/sh
if [ "$3" = '--clear' ]; then
  shift
  rm -f "$3/.obsolete-package"
fi
mkdir -p "$3/bin"
cp "$FIXTURE_BIN/fake-venv-python" "$3/bin/python"
chmod 700 "$3/bin/python"
`);
  });

  afterEach(() => fs.rmSync(root, {recursive: true, force: true}));

  function runInstaller(extra: NodeJS.ProcessEnv = {}) {
    return spawnSync('/bin/sh', [path.join(scripts, 'install-khmer24-runtime.sh')], {
      env: {...process.env, PATH: `${bin}:${process.env.PATH}`, FIXTURE_RUNTIME: runtime, FIXTURE_BIN: bin, ...extra},
      encoding: 'utf8', timeout: 10_000,
    });
  }

  test('failed verification preserves the previous installed bootstrap and wrapper', () => {
    fs.mkdirSync(path.join(runtime, 'venv', 'bin'), {recursive: true});
    fs.mkdirSync(path.join(runtime, 'cache', 'browsers', 'official', '158.0.1-beta.41-9038f86d'), {recursive: true});
    fs.copyFileSync(path.join(bin, 'fake-venv-python'), path.join(runtime, 'venv', 'bin', 'python'));
    fs.writeFileSync(path.join(runtime, 'bootstrap.py'), 'previous bootstrap\n');
    const oldWrapper = '#!/bin/sh\nexec "$(dirname "$0")/venv/bin/python" "$@"\n';
    writeExecutable(path.join(runtime, 'python'), oldWrapper);
    expect(runInstaller({FAIL_VERSION: '1'}).status).not.toBe(0);
    expect(fs.readFileSync(path.join(runtime, 'bootstrap.py'), 'utf8')).toBe('previous bootstrap\n');
    expect(fs.readFileSync(path.join(runtime, 'python'), 'utf8')).toBe(oldWrapper);
    expect(runInstaller().status).toBe(0);
    expect(fs.readFileSync(path.join(runtime, 'bootstrap.py'))).toEqual(fs.readFileSync(path.join(scripts, 'k24-bootstrap.py')));
  });

  test('failed fresh browser installation does not publish a runnable wrapper; retry succeeds', () => {
    expect(runInstaller({FAIL_FETCH: '1'}).status).not.toBe(0);
    expect(fs.existsSync(path.join(runtime, 'python'))).toBe(false);
    expect(fs.existsSync(path.join(runtime, 'bootstrap.py'))).toBe(false);
    expect(runInstaller().status).toBe(0);
    expect(fs.existsSync(path.join(runtime, 'python'))).toBe(true);
    expect(fs.readFileSync(path.join(runtime, 'bootstrap.py'))).toEqual(fs.readFileSync(path.join(scripts, 'k24-bootstrap.py')));
  });

  test('recovers a missing venv interpreter even when the wrapper and cache survive', () => {
    expect(runInstaller().status).toBe(0);
    fs.unlinkSync(path.join(runtime, 'venv', 'bin', 'python'));
    expect(runInstaller().status).toBe(0);
    expect(fs.existsSync(path.join(runtime, 'venv', 'bin', 'python'))).toBe(true);
  });

  test('repairs dangling interpreter symlinks before recreating the venv', () => {
    expect(runInstaller().status).toBe(0);
    const interpreterDir = path.join(runtime, 'venv', 'bin');
    fs.unlinkSync(path.join(interpreterDir, 'python'));
    for (const alias of ['python', 'python3', 'python3.14']) {
      fs.symlinkSync(path.join(root, 'missing-interpreter'), path.join(interpreterDir, alias));
    }
    // Match stdlib venv's behavior: an existing dangling link is not replaced.
    writeExecutable(path.join(bin, 'python3.14'), `#!/bin/sh
mkdir -p "$3/bin"
for alias in python python3 python3.14; do
  if [ ! -L "$3/bin/$alias" ]; then
    cp "$FIXTURE_BIN/fake-venv-python" "$3/bin/$alias"
    chmod 700 "$3/bin/$alias"
  fi
done
`);
    expect(runInstaller().status).toBe(0);
    for (const alias of ['python', 'python3', 'python3.14']) {
      expect(fs.statSync(path.join(interpreterDir, alias)).isFile()).toBe(true);
    }
    expect(fs.existsSync(path.join(root, 'missing-interpreter'))).toBe(false);
  });

  test('retries a partial repair after interpreter creation and dependency installation failure', () => {
    expect(runInstaller().status).toBe(0);
    fs.unlinkSync(path.join(runtime, 'venv', 'bin', 'python'));
    expect(runInstaller({FAIL_PIP_INSTALL: '1'}).status).not.toBe(0);
    expect(fs.existsSync(path.join(runtime, 'venv', 'bin', 'python'))).toBe(true);
    expect(runInstaller({FAIL_PIP_INSTALL: '1'}).status).not.toBe(0);
    expect(runInstaller().status).toBe(0);
  });

  test('repairs inconsistent dependencies when all runtime entry points still exist', () => {
    expect(runInstaller().status).toBe(0);
    const broken = path.join(runtime, '.broken-dependencies');
    const marker = path.join(runtime, '.repair-pending');
    const previousBootstrap = fs.readFileSync(path.join(runtime, 'bootstrap.py'));
    const previousWrapper = fs.readFileSync(path.join(runtime, 'python'));
    fs.writeFileSync(broken, 'broken');
    expect(runInstaller({FAIL_PIP_INSTALL: '1'}).status).not.toBe(0);
    expect(fs.existsSync(marker)).toBe(true);
    expect(fs.readFileSync(path.join(runtime, 'bootstrap.py'))).toEqual(previousBootstrap);
    expect(fs.readFileSync(path.join(runtime, 'python'))).toEqual(previousWrapper);
    expect(runInstaller().status).toBe(0);
    expect(fs.existsSync(broken)).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
  });

  test('rebuilds the isolated environment when an obsolete package survives pinned reinstallation', () => {
    expect(runInstaller().status).toBe(0);
    const obsolete = path.join(runtime, 'venv', '.obsolete-package');
    fs.writeFileSync(obsolete, 'conflicting installed package');
    expect(runInstaller().status).toBe(0);
    expect(fs.existsSync(obsolete)).toBe(false);
    expect(fs.existsSync(path.join(runtime, '.repair-pending'))).toBe(false);
  });

  test('refuses an overlapping installer and cleans abandoned staging files on the next run', () => {
    fs.mkdirSync(runtime, {recursive: true});
    const stale = path.join(runtime, '.bootstrap.abandoned');
    fs.writeFileSync(stale, 'abandoned staging file');
    const overlap = spawnSync('/bin/sh', ['-c', 'exec 9>"$FIXTURE_RUNTIME/.install.lock"; lockf -t 0 9 || exit 90; /bin/sh "$1"', 'fixture', path.join(scripts, 'install-khmer24-runtime.sh')], {
      env: {...process.env, PATH: `${bin}:${process.env.PATH}`, FIXTURE_RUNTIME: runtime, FIXTURE_BIN: bin},
      encoding: 'utf8', timeout: 10_000,
    });
    expect(overlap.status).not.toBe(90);
    expect(overlap.status).not.toBe(0);
    expect(fs.existsSync(path.join(runtime, 'python'))).toBe(false);
    expect(fs.existsSync(stale)).toBe(true);
    expect(runInstaller().status).toBe(0);
    expect(fs.existsSync(stale)).toBe(false);
  });
});
