@echo off
rem shutdown-after: shut down the PC after all Claude Code sessions finish.
rem Put this folder on PATH. Run "shutdown-after status" for the current state.
node "%~dp0cli.js" %*
