@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found in PATH.
  pause
  exit /b 1
)

call :ping
if not errorlevel 1 goto open
start "Video Station" /min node "%~dp0server.js"
node -e "const until=Date.now()+10000; async function ready(){try { const r=await fetch('http://127.0.0.1:8791/api/ping',{signal:AbortSignal.timeout(800)}); if ((await r.json()).app==='ivp-video-station') return; } catch {} if(Date.now()>until) process.exitCode=1; else setTimeout(ready,250); } ready();"
if errorlevel 1 (
  echo Video Station did not respond on port 8791.
  pause
  exit /b 1
)

:open
set "IVP_CHROME_FLAGS=--app=http://localhost:8791/ --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows"
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" (
  start "" "%ProgramFiles%\Google\Chrome\Application\chrome.exe" --user-data-dir="%~dp0data\video-chrome-profile" %IVP_CHROME_FLAGS%
  exit /b 0
)
if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" (
  start "" "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" --user-data-dir="%~dp0data\video-chrome-profile" %IVP_CHROME_FLAGS%
  exit /b 0
)
if exist "%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe" (
  start "" "%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe" --user-data-dir="%~dp0data\video-chrome-profile" %IVP_CHROME_FLAGS%
  exit /b 0
)
where chrome >nul 2>nul
if not errorlevel 1 (
  start "" chrome --user-data-dir="%~dp0data\video-chrome-profile" %IVP_CHROME_FLAGS%
  exit /b 0
)
echo Chrome was not found. Open http://localhost:8791/ in Chrome.
pause
exit /b 1

:ping
node -e "fetch('http://127.0.0.1:8791/api/ping',{signal:AbortSignal.timeout(800)}).then(r=>r.json()).then(j=>{ if(j.app!=='ivp-video-station')process.exitCode=1 }).catch(()=>{process.exitCode=1})"
exit /b %errorlevel%
