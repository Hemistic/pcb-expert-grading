@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
set "PCB_PY="
for /d %%K in ("%ProgramFiles%\KiCad\*") do if exist "%%~fK\bin\python.exe" set "PCB_PY=%%~fK\bin\python.exe"
if not defined PCB_PY for /d %%K in ("%LOCALAPPDATA%\Programs\Python\Python3*") do if exist "%%~fK\python.exe" set "PCB_PY=%%~fK\python.exe"
if not defined PCB_PY set "PCB_PY=python"
if "%~1"=="" goto prompt
"%PCB_PY%" -B -X utf8 "%~dp0scripts\grade.py" "%~1"
goto done
:prompt
"%PCB_PY%" -B -X utf8 "%~dp0scripts\grade.py"
:done
if errorlevel 1 pause
endlocal
