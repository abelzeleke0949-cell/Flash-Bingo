# Build Phoenix Bingo Frontend
Write-Host "Building Phoenix Bingo Frontend..." -ForegroundColor Green
Set-Location "$PSScriptRoot\frontend"
npm run build
Write-Host "Build complete!" -ForegroundColor Green
