# Weekly graceful recycle for the agent daemon.
# Pause first (the worker stops claiming new items and lets the in-flight job
# finish), confirm the pause landed, then restart the service and resume.
# Restarting first would SIGKILL a Chrome session mid-submit; restarting after a
# failed pause is no better, so any pause failure aborts without touching the
# service.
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
  return $LASTEXITCODE
}

function Test-Paused {
  $raw = & $Node $cli status --json --data $data 2>$null
  if ($LASTEXITCODE -ne 0 -or -not $raw) { return $false }
  try {
    $st = ($raw | Out-String) | ConvertFrom-Json
    return [bool]$st.data.paused.active
  } catch {
    return $false
  }
}

try {
  $code = Invoke-Cli "pause --reason weekly-recycle"
  if ($code -ne 0) { throw "pause command failed (exit $code); leaving service untouched" }
  if (-not (Test-Paused)) { throw "pause was not confirmed by status; leaving service untouched" }
  # Give an in-flight review enough time to finish and commit (browserCreateMs
  # is 150s plus GPMLogin start/journey; 4 minutes leaves headroom).
  Start-Sleep -Seconds 240
  Restart-Service -Name $ServiceName -Force
  Start-Sleep -Seconds 15
  $resumeCode = Invoke-Cli "resume"
  if ($resumeCode -ne 0) { throw "resume command failed (exit $resumeCode)" }
} catch {
  Write-Warning "weekly recycle failed: $($_.Exception.Message)"
  try { Invoke-Cli "resume" | Out-Null } catch { }
  exit 1
}
