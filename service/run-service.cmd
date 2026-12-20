@echo off
rem Starts the Portlock service with the app's own Node runtime (Electron run as Node).
rem Lives in resources\app.asar.unpacked\service\ so Portlock.exe is three folders up.
set ELECTRON_RUN_AS_NODE=1
"%~dp0..\..\..\Portlock.exe" "%~dp0index.cjs" %*
