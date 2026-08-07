# Phoenix Bingo - Complete Startup Guide
# Run this script to see instructions for starting all components

Write-Host @"

===============================================
   PHOENIX BINGO - STARTUP INSTRUCTIONS
===============================================

Prerequisites:
1. MongoDB must be running locally
2. Node.js installed

STARTUP STEPS:
--------------

Step 1: Build Frontend (first time or after changes)
  .\build-frontend.ps1

Step 2: Start Backend (Terminal 1)
  .\start-backend.ps1

Step 3: Start ngrok (Terminal 2)
  .\start-ngrok.ps1

Step 4: Update FRONTEND_URL
  - Copy the ngrok HTTPS URL (e.g., https://xxxx.ngrok-free.dev)
  - Update backend\.env file with the new URL
  - Restart the backend

QUICK COMMANDS:
---------------
  ngrok http 3000          - Start ngrok (after restarting terminal)
  cd backend; npm run dev  - Start backend manually
  cd frontend; npm run build - Build frontend manually

===============================================

"@ -ForegroundColor Cyan
