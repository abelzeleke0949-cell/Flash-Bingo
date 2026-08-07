# Start ngrok tunnel for Phoenix Bingo
Write-Host "Starting ngrok tunnel on port 3000..." -ForegroundColor Yellow
Write-Host "After ngrok starts, copy the HTTPS URL and update FRONTEND_URL in backend\.env if needed" -ForegroundColor Cyan
Set-Location "c:\Users\Ki-DAN\Desktop\ga"
.\ngrok.exe http 3000
