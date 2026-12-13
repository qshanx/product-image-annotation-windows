@echo off
setlocal DisableDelayedExpansion
set "NODE=%~dp0bin\node.exe"
if not exist "%NODE%" set "NODE=%~dp0plugins\product-image-annotation\bin\node.exe"
if not exist "%NODE%" (
  echo Extract the entire package before running this installer.
  pause
  exit /b 1
)
echo Setting up automatic updates. If Git is missing, MinGit will be added to your user PATH.
"%NODE%" "%~dp0install\migrate.cjs"
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" pause
if "%RESULT%"=="0" timeout /t 6 >nul
exit /b %RESULT%
