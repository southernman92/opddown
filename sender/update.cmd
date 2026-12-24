@echo off
rem Update HISOPDDown sender (Windows) - nightly from Task Scheduler or by hand
rem   C:\opddown\sender\update.cmd          real work is in update.js
setlocal
cd /d "%~dp0.."
set "NODE=node"
where node >nul 2>&1 || set "NODE=%ProgramFiles%\nodejs\node.exe"
rem keep "exit /b" on the same line: this file may be replaced while node runs
"%NODE%" sender\update.js %* & exit /b
rem --- cmd.exe resumes a replaced batch file at the same byte offset.
rem --- The version before 2026-12-24 lands on the next command (byte 666).
rem --- Do not edit the lines above without test/update.test.js passing.
rem -------------------------------------------
node sender\update.js & exit /b
