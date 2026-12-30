@echo off
setlocal
cd /d "E:\Decibel Music Bot"

set "TEMP=E:\Decibel Music Bot\runtime\tmp"
set "TMP=E:\Decibel Music Bot\runtime\tmp"
set "XDG_CACHE_HOME=E:\Decibel Music Bot\runtime\cache"

node scripts\setup.mjs --update-ytdlp
pause
