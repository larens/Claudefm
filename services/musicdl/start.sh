#!/bin/sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
PYTHON_BIN="${MUSICDL_PYTHON:-/private/tmp/claudefm-venv/bin/python}"

export PYTHONPATH="${MUSICDL_SITE_PACKAGES:-/private/tmp/claudefm-venv/lib/python3.11/site-packages}${PYTHONPATH:+:${PYTHONPATH}}"
cd "${SCRIPT_DIR}"
exec "${PYTHON_BIN}" "${SCRIPT_DIR}/musicdl_server.py"
