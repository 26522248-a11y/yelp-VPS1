# Install/refresh the agent daemon as a Windows service via NSSM.
# Run PowerShell as Administrator.
#
# Chrome login farm needs an interactive desktop; a service in Session 0 cannot
# drive headful Chrome. Use Task Scheduler "Run only when user is logged on"
# for the daemon, or a separate desktop-session helper for cold login.
param(
  [string]$ServiceName = "AgentDaemon",
  [string]$Nssm = "C:\Tools\nssm\nssm.exe",
  [string]$Node = "C:\Program Files\nodejs\node.exe",
  [string]$Repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
)

$ErrorActionPreference = "Stop"
if (-not (Test-Path $Nssm)) { throw "NSSM not found: $Nssm" }
if (-not (Test-Path $Node)) { throw "node.exe not found: $Node" }
$daemon = Join-Path $Repo "agent\bin\daemon.js"
$data = Join-Path $Repo "agent\data"
$logDir = Join-Path $data "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

$existing = & sc.exe query $ServiceName 2>$null
if ($LASTEXITCODE -ne 0) {
  & $Nssm install $ServiceName $Node $daemon
} else {
  & $Nssm set $ServiceName Application $Node
  & $Nssm set $ServiceName AppParameters $daemon
}

& $Nssm set $ServiceName AppDirectory $Repo
& $Nssm set $ServiceName DisplayName "Agent pipeline daemon"
& $Nssm set $ServiceName Description "Long-lived Yelp recon/action daemon (SQLite WAL)"
& $Nssm set $ServiceName Start SERVICE_AUTO_START
& $Nssm set $ServiceName AppStdout (Join-Path $logDir "daemon.stdout.log")
& $Nssm set $ServiceName AppStderr (Join-Path $logDir "daemon.stderr.log")
& $Nssm set $ServiceName AppRotateFiles 1
& $Nssm set $ServiceName AppRotateBytes 5242880
& $Nssm set $ServiceName AppExit Default Restart
& $Nssm set $ServiceName AppRestartDelay 5000
& $Nssm set $ServiceName AppThrottle 10000
& $Nssm set $ServiceName AppStopMethodConsole 20000
& $Nssm set $ServiceName AppStopMethodWindow 20000
& $Nssm set $ServiceName AppStopMethodThreads 20000
& $Nssm set $ServiceName AppEnvironmentExtra "AGENT_DATA=$data" "NODE_ENV=production"

# Restart backoff at the OS level too: 5s, 10s, 30s, then 60s.
& sc.exe failure $ServiceName reset= 3600 actions= restart/5000/restart/10000/restart/30000/restart/60000

# Weekly graceful recycle at 04:00 Sunday (low peak): pause -> wait -> restart
# -> resume. A plain Restart-Service can kill a Chrome session mid-submit.
$recycle = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$Repo\agent\ops\weekly-recycle.ps1`" -ServiceName $ServiceName -Node `"$Node`" -Repo `"$Repo`""
schtasks.exe /Create /TN "$ServiceName-WeeklyRecycle" /TR $recycle /SC WEEKLY /D SUN /ST 04:00 /RU SYSTEM /RL HIGHEST /F | Out-Null

Start-Service $ServiceName
Write-Host "Installed $ServiceName"
Write-Host "Control: node agent/bin/cli.js health --json"
Write-Host "Status : node agent/bin/cli.js status --json"
Write-Host "Logs   : $logDir"
Write-Host "WARNING: a Windows service runs in Session 0 and cannot drive headful Chrome."
Write-Host "         For cold logins, run the daemon from Task Scheduler with 'Run only when user is logged on',"
Write-Host "         or use a separate desktop-session helper. The weekly recycle task pauses/resumes around the restart."
