@echo off
rem Create HISOPDDown Task Scheduler jobs (run once in cmd "Run as administrator")
rem   C:\opddown\sender\install-tasks.cmd
rem Same schedule as cron: every 30 min 07:00-20:30, 01:00 resend 2 days + clinics, 02:30 update
rem Running it again replaces the 3 tasks (/F)
setlocal
pushd "%~dp0.." || exit /b 1
set "APP=%CD%"
popd
if not "%APP: =%"=="%APP%" ( echo [install-tasks] install folder must not contain spaces: %APP% & exit /b 1 )
if not exist %APP%\logs mkdir %APP%\logs
if exist %APP%\send-opd.bat goto :tasks
rem send-opd.bat is not tracked by git: each hospital may add its own settings to it
set "NODE=%ProgramFiles%\nodejs\node.exe"
if not exist "%NODE%" for /f "delims=" %%i in ('where node') do set "NODE=%%i"
if not exist "%NODE%" ( echo [install-tasks] Node.js not found - install it first & exit /b 1 )
> %APP%\send-opd.bat echo @echo off
>> %APP%\send-opd.bat echo cd /d %APP%
>> %APP%\send-opd.bat echo "%NODE%" sender\send.js %%* ^>^> %APP%\logs\send.log 2^>^&1
echo [install-tasks] created %APP%\send-opd.bat
:tasks
schtasks /Create /TN "OPDDown\send-every-30min" /TR "%APP%\send-opd.bat" /SC DAILY /ST 07:00 /RI 30 /DU 14:00 /RU SYSTEM /RL HIGHEST /F || goto :fail
schtasks /Create /TN "OPDDown\send-nightly" /TR "%APP%\send-opd.bat --days 2 --clinics" /SC DAILY /ST 01:00 /RU SYSTEM /RL HIGHEST /F || goto :fail
schtasks /Create /TN "OPDDown\update-nightly" /TR "cmd /c %APP%\sender\update.cmd >> %APP%\logs\update.log 2>&1" /SC DAILY /ST 02:30 /RU SYSTEM /RL HIGHEST /F || goto :fail
echo.
echo [install-tasks] OK - 3 tasks created:
schtasks /Query /TN "OPDDown\send-every-30min"
schtasks /Query /TN "OPDDown\send-nightly"
schtasks /Query /TN "OPDDown\update-nightly"
endlocal & exit /b 0
:fail
echo [install-tasks] schtasks failed - open cmd with "Run as administrator" and try again
endlocal & exit /b 1
