# Weekly graceful recycle for the agent daemon.
# Pause first (the worker stops claiming new items and lets the in-flight job
# finish), then restart the service and resume. Restarting first would SIGKILL
# a Chrome session mid-submit.
param(
  [string]$ServiceName = "AgentDaemon",
  [string]$Node = "C:\Program Files\nodejs\node.exe",
  [string]$Repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
)

$ErrorActionPreference = "Stop"
$cli = Join-Path $Repo "agent\bin\cli.js"
$data = Join-Path $Repo "agent\data"

function Invoke-Cli([string]$args) {
  # Pause/resume write kv; they need the same data dir as the service.
  & $Node $cli @($args.Split(" ")) --data $data --json 2>$null | Out-Null
}

try {
  Invoke-Cli "pause --reason weekly-recycle"
  # Give an in-flight review enough time to finish and commit (submit budget is
  # 90s for browser transport; 2 minutes leaves headroom).
  Start-Sleep -Seconds 120
  Restart-Service -Name $ServiceName -Force
  Start-Sleep -Seconds 15
  Invoke-Cli "resume"
} catch {
  Write-Warning "weekly recycle failed: $($_.Exception.Message)"
  try { Invoke-Cli "resume" } catch { }
  exit 1
}
