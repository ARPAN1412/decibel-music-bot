@echo off
setlocal
cd /d "E:\Decibel Music Bot"

if not exist "E:\Decibel Music Bot\runtime\tmp" mkdir "E:\Decibel Music Bot\runtime\tmp"
if not exist "E:\Decibel Music Bot\runtime\cache\npm" mkdir "E:\Decibel Music Bot\runtime\cache\npm"
if not exist "E:\Decibel Music Bot\runtime\home" mkdir "E:\Decibel Music Bot\runtime\home"

set "TEMP=E:\Decibel Music Bot\runtime\tmp"
set "TMP=E:\Decibel Music Bot\runtime\tmp"
set "npm_config_cache=E:\Decibel Music Bot\runtime\cache\npm"
set "XDG_CACHE_HOME=E:\Decibel Music Bot\runtime\cache"

node scripts\launcher.mjs %*
if errorlevel 1 (
    echo.
    echo [Decibel] Process exited with an error. Check logs in E:\Decibel Music Bot\logs\
    pause
)
