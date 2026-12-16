@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
set "PCB_PY="
for /d %%P in ("%LOCALAPPDATA%\Programs\Python\Python3*") do if exist "%%~fP\python.exe" set "PCB_PY=%%~fP\python.exe"
if not defined PCB_PY for /d %%K in ("%ProgramFiles%\KiCad\*") do if exist "%%~fK\bin\python.exe" set "PCB_PY=%%~fK\bin\python.exe"
if not defined PCB_PY set "PCB_PY=python"
if "%~1"=="" goto choose
"%PCB_PY%" -B -X utf8 "%~dp0scripts\portable.py" receive "%~1" --show
goto done
:choose
"%PCB_PY%" -B -X utf8 "%~dp0scripts\portable.py" receive --show
:done
if errorlevel 1 (
    pause
    exit /b 1
)
endlocal
