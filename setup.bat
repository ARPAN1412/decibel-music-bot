@echo off
setlocal
cd /d "E:\Decibel Music Bot"

if not exist "E:\Decibel Music Bot\runtime\tmp" mkdir "E:\Decibel Music Bot\runtime\tmp"
if not exist "E:\Decibel Music Bot\runtime\cache\npm" mkdir "E:\Decibel Music Bot\runtime\cache\npm"

set "TEMP=E:\Decibel Music Bot\runtime\tmp"
set "TMP=E:\Decibel Music Bot\runtime\tmp"
set "npm_config_cache=E:\Decibel Music Bot\runtime\cache\npm"
set "XDG_CACHE_HOME=E:\Decibel Music Bot\runtime\cache"

echo ========================================================
echo   Decibel Music Bot — E-Drive Setup ^& Dependency Install
echo ========================================================
echo.
call npm.cmd install
if errorlevel 1 (
    echo [ERROR] npm install failed!
    pause
    exit /b 1
)

echo.
node scripts\setup.mjs %*
if errorlevel 1 (
    echo [ERROR] Portable runtime setup failed!
    pause
    exit /b 1
)

echo.
echo [DONE] Setup complete! Copy .env.example to .env, add your DISCORD_TOKEN and DISCORD_CLIENT_ID, then run start.bat.
pause
