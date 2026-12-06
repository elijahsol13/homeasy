"""Run the isolated Khmer24 Camoufox runtime without changing the shared cache."""
import runpy
import sys
from pathlib import Path

import platformdirs

root = Path(__file__).resolve().parent
cache = root / "cache"
cache.mkdir(mode=0o700, exist_ok=True)
original_cache_dir = platformdirs.user_cache_dir


def isolated_cache_dir(appname=None, *args, **kwargs):
    if appname == "camoufox":
        return str(cache)
    return original_cache_dir(appname, *args, **kwargs)


platformdirs.user_cache_dir = isolated_cache_dir
from camoufox.pkgman import INSTALL_DIR

if INSTALL_DIR.resolve() != cache.resolve():
    raise RuntimeError("Camoufox cache isolation failed")
args = sys.argv[1:]
if not args:
    raise SystemExit("Supply a Python script or -m module")
if args[0] == "-m":
    sys.argv = args[1:]
    runpy.run_module(sys.argv[0], run_name="__main__")
else:
    sys.argv = args
    runpy.run_path(args[0], run_name="__main__")
