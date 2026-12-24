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
if not exist %APP%\send-opd.bat ( echo [install-tasks] missing %APP%\send-opd.bat - create it first, see manual 5.6 & exit /b 1 )
if not exist %APP%\logs mkdir %APP%\logs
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
