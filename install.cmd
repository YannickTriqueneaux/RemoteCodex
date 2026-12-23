@echo off
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0install.ps1" %*
set "installerExit=%errorlevel%"
if "%~1"=="" pause
exit /b %installerExit%
