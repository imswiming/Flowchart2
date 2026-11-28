@echo off
rem Double-click to install or update. The window stays open so the messages can be read.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
echo.
echo Exit code: %errorlevel%
pause
