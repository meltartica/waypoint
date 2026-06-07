Write-Host "Starting Waypoint..." -ForegroundColor Cyan
Set-Location $PSScriptRoot

# Start API
$api = Start-Process -FilePath "bun" -ArgumentList "run","apps/api/src/index.ts" -WindowStyle Hidden -PassThru
Write-Host "API starting on port 3002 (PID: $($api.Id))" -ForegroundColor Green

# Start Web
$web = Start-Process -FilePath "bun" -ArgumentList "run","--filter","@waypoint/web","dev" -WindowStyle Hidden -PassThru
Write-Host "Web starting on port 5173 (PID: $($web.Id))" -ForegroundColor Green

Start-Sleep -Seconds 4

# Verify
try { $health = Invoke-RestMethod -Uri "http://localhost:3002/health" -TimeoutSec 5; Write-Host "API: $($health.status)" -ForegroundColor Green } catch { Write-Host "API: Failed to start" -ForegroundColor Red }
try { $webTest = Invoke-WebRequest -Uri "http://localhost:5173" -TimeoutSec 5; Write-Host "Web: Running" -ForegroundColor Green } catch { Write-Host "Web: Failed to start" -ForegroundColor Red }

Write-Host ""
Write-Host "Press Ctrl+C to stop servers" -ForegroundColor Yellow

# Keep alive
try { while ($true) { Start-Sleep -Seconds 60 } } finally {
  Write-Host "Stopping servers..." -ForegroundColor Red
  Stop-Process -Id $api.Id -Force -ErrorAction SilentlyContinue
  Stop-Process -Id $web.Id -Force -ErrorAction SilentlyContinue
}
