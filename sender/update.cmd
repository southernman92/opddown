@echo off
rem Update HISOPDDown sender (Windows) - run nightly from Task Scheduler or by hand
rem   C:\opddown\sender\update.cmd
setlocal
cd /d "%~dp0.."
if not exist .git ( echo [update] not a git checkout ^(installed from zip^) & exit /b 1 )
for /f %%i in ('git -c safe.directory^=* rev-parse --short HEAD') do set OLD=%%i
git -c safe.directory=* fetch -q origin main || ( echo [update] cannot fetch from GitHub & exit /b 1 )
git -c safe.directory=* diff --quiet || ( echo [update] local changes found, update skipped & git status --short & exit /b 1 )
git -c safe.directory=* merge -q --ff-only origin/main || ( echo [update] merge failed & exit /b 1 )
for /f %%i in ('git -c safe.directory^=* rev-parse --short HEAD') do set NEW=%%i
if "%OLD%"=="%NEW%" ( echo [update] %date% %time% already up to date %NEW% & exit /b 0 )
set NEEDNPM=0
if not exist node_modules\mysql2 set NEEDNPM=1
git -c safe.directory=* diff --quiet %OLD% %NEW% -- package-lock.json || set NEEDNPM=1
if "%NEEDNPM%"=="1" call npm ci --omit=dev --ignore-scripts --no-audit --no-fund -s
echo [update] %date% %time% updated %OLD% -^> %NEW%
endlocal
