@echo off
rem Starts the Drawgate service with the app's own Node runtime (Electron run as Node).
rem Lives in resources\app.asar.unpacked\service\ so Drawgate.exe is three folders up.
set ELECTRON_RUN_AS_NODE=1
"%~dp0..\..\..\Drawgate.exe" "%~dp0index.cjs" %*
