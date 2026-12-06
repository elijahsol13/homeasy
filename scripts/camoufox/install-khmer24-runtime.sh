#!/bin/sh
set -eu
umask 077

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
repo_dir=$(CDPATH='' cd -- "$script_dir/../.." && pwd)
runtime_dir="$repo_dir/data/k24_runtime"
browser_version='official/stable/158.0.1-beta.41'
browser_directory='158.0.1-beta.41-9038f86d'

verify_dependencies() {
    "$runtime_dir/venv/bin/python" -c 'import sys; sys.exit(0 if sys.version_info[:2] == (3, 14) else "Expected Python 3.14")' || return 1
    "$runtime_dir/venv/bin/python" -m pip check || return 1
    "$runtime_dir/venv/bin/python" - "$script_dir/k24-requirements.txt" <<'PY'
from importlib.metadata import version
from pathlib import Path
import sys

for line in Path(sys.argv[1]).read_text().splitlines():
    if not line or line.startswith('#'):
        continue
    name, expected = line.split('==', 1)
    if version(name) != expected:
        raise SystemExit(f'{name}: installed version differs from {expected}')
PY
}

verify_browser() {
    version_output=$(COLUMNS=120 "$runtime_dir/venv/bin/python" "$bootstrap_tmp" -m camoufox version)
    printf '%s\n' "$version_output"
    case "$version_output" in
        *'158.0.1-beta.41'*'9038f86d666c'*) ;;
        *) echo 'Unexpected active Khmer24 browser version.' >&2; return 1 ;;
    esac
    if [ ! -d "$runtime_dir/cache/browsers/official/$browser_directory" ]; then
        echo 'Pinned Khmer24 browser directory is missing.' >&2
        return 1
    fi
}

if [ "$(uname -s)" != Darwin ]; then
    echo 'The pinned Khmer24 runtime is for macOS.' >&2
    exit 1
fi

mkdir -p "$runtime_dir"
# Hold a kernel lock for the entire installation. A stale lock file is harmless.
exec 9>>"$runtime_dir/.install.lock"
if ! lockf -t 0 9; then
    echo 'Another Khmer24 runtime installation is active.' >&2
    exit 1
fi
# Only the lock holder may remove temporary files left by an interrupted run.
rm -f "$runtime_dir"/.bootstrap.* "$runtime_dir"/.python.*
repair_pending="$runtime_dir/.repair-pending"
bootstrap_tmp=''
wrapper_tmp=''
cleanup() {
    [ -z "$bootstrap_tmp" ] || rm -f "$bootstrap_tmp"
    [ -z "$wrapper_tmp" ] || rm -f "$wrapper_tmp"
}
trap cleanup 0
trap 'exit 1' HUP INT TERM
bootstrap_tmp=$(mktemp "$runtime_dir/.bootstrap.XXXXXXXX")
install -m 600 "$script_dir/k24-bootstrap.py" "$bootstrap_tmp"

if [ -e "$repair_pending" ] || [ ! -x "$runtime_dir/venv/bin/python" ] ||
   [ ! -x "$runtime_dir/python" ] || [ ! -d "$runtime_dir/cache/browsers/official/$browser_directory" ] ||
   ! verify_dependencies; then
    # A failed dependency installation must be retried even if it has already
    # recreated the interpreter and the old wrapper and cache still exist.
    touch "$repair_pending"
    # stdlib venv preserves existing symlinks, even when their targets are gone.
    for alias in python python3 python3.14; do
        interpreter="$runtime_dir/venv/bin/$alias"
        if [ -L "$interpreter" ] && [ ! -x "$interpreter" ]; then
            rm -f "$interpreter"
        fi
    done
    python3.14 -m venv "$runtime_dir/venv"
    "$runtime_dir/venv/bin/python" -c 'import sys; sys.exit(0 if sys.version_info[:2] == (3, 14) else "Expected Python 3.14")'
    "$runtime_dir/venv/bin/python" -m pip install --force-reinstall -r "$script_dir/k24-requirements.txt"
    # Reinstalling the pins does not remove obsolete conflicting distributions.
    # Only rebuild the dedicated venv if verification still fails after repair.
    if ! verify_dependencies; then
        python3.14 -m venv --clear "$runtime_dir/venv"
        "$runtime_dir/venv/bin/python" -c 'import sys; sys.exit(0 if sys.version_info[:2] == (3, 14) else "Expected Python 3.14")'
        "$runtime_dir/venv/bin/python" -m pip install -r "$script_dir/k24-requirements.txt"
    fi
    verify_dependencies
    "$runtime_dir/venv/bin/python" "$bootstrap_tmp" -m camoufox set "$browser_version"
fi

# Keep the existing entry point usable until the candidate passes verification.
verify_browser
wrapper_tmp=$(mktemp "$runtime_dir/.python.XXXXXXXX")
cat > "$wrapper_tmp" <<'WRAPPER'
#!/bin/sh
runtime_dir="$(dirname "$0")"
exec "$runtime_dir/venv/bin/python" "$runtime_dir/bootstrap.py" "$@"
WRAPPER
chmod 700 "$wrapper_tmp"
mv -f "$bootstrap_tmp" "$runtime_dir/bootstrap.py"
bootstrap_tmp=''
mv -f "$wrapper_tmp" "$runtime_dir/python"
wrapper_tmp=''
rm -f "$repair_pending"
