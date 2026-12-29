@echo off
setlocal DisableDelayedExpansion
echo FastCompute - Intel Arc GPU-PV host test
echo Windows and the driver share your card. No fixed split is requested.
echo Windows will ask to run PowerShell as administrator for this test only.
echo Review the second prompt before creating a temporary VM with no disk or network.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -File "%~dp0gpu-pv-test.ps1"
set "result=%errorlevel%"
pause
exit /b %result%
