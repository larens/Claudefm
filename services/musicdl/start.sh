#!/bin/sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

if [ -n "${MUSICDL_PYTHON:-}" ]; then
  PYTHON_BIN="${MUSICDL_PYTHON}"
elif [ -x "${SCRIPT_DIR}/../../.venv/bin/python" ]; then
  PYTHON_BIN="${SCRIPT_DIR}/../../.venv/bin/python"
elif [ -x "${SCRIPT_DIR}/.venv/bin/python" ]; then
  PYTHON_BIN="${SCRIPT_DIR}/.venv/bin/python"
elif [ -x "/private/tmp/claudefm-venv/bin/python" ]; then
  PYTHON_BIN="/private/tmp/claudefm-venv/bin/python"
elif command -v python3 >/dev/null 2>&1; then
  PYTHON_BIN="$(command -v python3)"
else
  echo "MusicDL: python3 not found. Set MUSICDL_PYTHON to a Python interpreter with musicdl installed." >&2
  exit 127
fi

if [ -n "${MUSICDL_SITE_PACKAGES:-}" ]; then
  export PYTHONPATH="${MUSICDL_SITE_PACKAGES}${PYTHONPATH:+:${PYTHONPATH}}"
elif [ "${PYTHON_BIN}" = "/private/tmp/claudefm-venv/bin/python" ]; then
  export PYTHONPATH="/private/tmp/claudefm-venv/lib/python3.11/site-packages${PYTHONPATH:+:${PYTHONPATH}}"
fi

cd "${SCRIPT_DIR}"
exec "${PYTHON_BIN}" "${SCRIPT_DIR}/musicdl_server.py"
