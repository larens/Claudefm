@echo off
setlocal EnableExtensions

set "DIR=%~dp0"
set "PY=%MUSICDL_PYTHON%"

if not defined PY if exist "%DIR%..\..\.venv\Scripts\python.exe" set "PY=%DIR%..\..\.venv\Scripts\python.exe"
if not defined PY if exist "%DIR%.venv\Scripts\python.exe" set "PY=%DIR%.venv\Scripts\python.exe"
if not defined PY (
  where python3 >nul 2>nul && set "PY=python3"
)
if not defined PY (
  where python >nul 2>nul && set "PY=python"
)

if not defined PY (
  echo MusicDL: python not found. Set MUSICDL_PYTHON to a Python interpreter with musicdl installed. 1>&2
  exit /b 127
)

cd /d "%DIR%"
"%PY%" "%DIR%musicdl_server.py"
