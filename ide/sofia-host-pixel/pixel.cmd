@echo off
rem pixel.cmd main.sf: run a Sofia program on the pixel host (python pixel.py main.sf).
rem Python: SOFIA_PYTHON if set, else the one of a sofia-script release this folder was unpacked into (..\python), else python.
setlocal
set "PY=python"
if exist "%~dp0..\python\python.exe" set "PY=%~dp0..\python\python.exe"
if defined SOFIA_PYTHON set "PY=%SOFIA_PYTHON%"
"%PY%" "%~dp0pixel.py" %*
