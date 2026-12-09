@echo off
setlocal DisableDelayedExpansion
set "NODE=%~dp0bin\node.exe"
if not exist "%NODE%" set "NODE=%~dp0plugins\product-image-annotation\bin\node.exe"
if not exist "%NODE%" (
  echo Extract the entire package before running this installer.
  pause
  exit /b 1
)
"%NODE%" "%~dp0install\migrate.cjs"
set "RESULT=%ERRORLEVEL%"
pause
exit /b %RESULT%
