@echo off
rem
rem modu one-click launcher (non-container form) for Windows.
rem
rem   start.cmd            -> same as: node scripts\modu-platform.mjs up
rem   start.cmd shop       -> run an example / a project dir / --app <id>
rem   start.cmd down|status|logs|doctor
rem
rem Implementation lives in scripts\modu-platform.mjs; this file only fixes cwd
rem (double-click starts in the file's folder, which is fine here) and Node's absence.
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [x] Node not found. Need Node 24 or newer: https://nodejs.org/
  exit /b 1
)

node scripts\modu-platform.mjs %*
if errorlevel 1 pause
