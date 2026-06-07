@echo off
cd /d "%~dp0"
start "Waypoint API" /min bun run apps/api/src/index.ts
start "Waypoint Web" /min bun run --filter @waypoint/web dev
echo Waypoint servers starting...
echo API: http://localhost:3002
echo Web: http://localhost:5173
