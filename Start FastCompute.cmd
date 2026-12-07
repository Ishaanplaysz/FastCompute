@echo off
rem Opens FastCompute (development build). First time: run "node scripts\dev.mjs install".
start "" "%LOCALAPPDATA%\FastCompute\dev\node_modules\electron\dist\electron.exe" "%~dp0."
