@echo off
rem Khula in the terminal. It is part of the app, in the folder "resources\bin".
setlocal
set ELECTRON_RUN_AS_NODE=1
"%~dp0..\..\Khula.exe" "%~dp0..\app.asar.unpacked\dist\core\cli.js" %*
