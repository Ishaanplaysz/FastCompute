# Saves the Cloudflare TURN key for testing the private relay on THIS PC (never in chat, never in the repo), checks
# that it works, and writes a short-lived relay pass for scripts/relay-smoke.js --ice.
#   powershell -ExecutionPolicy Bypass -File scripts\relay-key.ps1          asks for the key id and secret
#   powershell -ExecutionPolicy Bypass -File scripts\relay-key.ps1 -Ice     only makes a new relay pass (1 hour)
# The secret is stored locked to this Windows account (DPAPI) in %LOCALAPPDATA%\FastCompute\dev\relay-key.json.
param([switch]$Ice)
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:LOCALAPPDATA 'FastCompute\dev'
New-Item -ItemType Directory -Force $dir | Out-Null
$keyFile = Join-Path $dir 'relay-key.json'
$iceFile = Join-Path $dir 'relay-test\ice.json'
New-Item -ItemType Directory -Force (Split-Path $iceFile) | Out-Null

function Get-Secret([string]$locked) {
  $s = ConvertTo-SecureString $locked
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}

function New-RelayPass([string]$id, [string]$secret, [int]$ttl) {
  $url = "https://rtc.live.cloudflare.com/v1/turn/keys/$id/credentials/generate-ice-servers"
  $r = Invoke-RestMethod -Method Post -Uri $url -Headers @{ Authorization = "Bearer $secret" } -ContentType 'application/json' -Body (@{ ttl = $ttl } | ConvertTo-Json)
  if (-not $r.iceServers) { throw 'Cloudflare sent no relay servers' }
  return $r
}

if ($Ice) {
  if (-not (Test-Path $keyFile)) { throw 'No key saved yet. Run this without -Ice first.' }
  $saved = Get-Content $keyFile -Raw | ConvertFrom-Json
  $pass = New-RelayPass $saved.id (Get-Secret $saved.secret) 3600
} else {
  $Host.UI.RawUI.WindowTitle = 'FastCompute - paste the Cloudflare key'
  Write-Host ''
  Write-Host 'FastCompute: save the Cloudflare TURN key (for testing on this PC)' -ForegroundColor Cyan
  Write-Host 'Paste each value (Ctrl+V or right-click) and press Enter. The secret stays hidden while you paste it.'
  Write-Host ''
  $pass = $null
  while (-not $pass) {
    $id = (Read-Host 'TURN key ID (the shorter code)').Trim()
    if ($id -notmatch '^[0-9a-fA-F]{16,64}$') {
      Write-Host 'That does not look like the key ID (only letters a-f and numbers). Try again.' -ForegroundColor Yellow
      continue
    }
    $secure = Read-Host 'TURN key secret / API token (the longer code)' -AsSecureString
    $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { $secret = ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)).Trim() } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
    if ($secret.Length -lt 20) {
      Write-Host 'That secret is too short. Copy the whole one from Cloudflare, then start again with the ID.' -ForegroundColor Yellow
      continue
    }
    Write-Host 'Checking it with Cloudflare...'
    try {
      $pass = New-RelayPass $id $secret 3600
    } catch {
      Write-Host "Cloudflare said no: $($_.Exception.Message)" -ForegroundColor Red
      Write-Host 'Nothing was saved. Check that the ID and the secret come from the same key, then try again.'
      Write-Host ''
    }
  }
  $locked = ConvertFrom-SecureString (ConvertTo-SecureString $secret -AsPlainText -Force)
  [IO.File]::WriteAllText($keyFile, (@{ id = $id; secret = $locked; saved = (Get-Date).ToString('s') } | ConvertTo-Json), (New-Object Text.UTF8Encoding $false))
  $secret = $null
}

[IO.File]::WriteAllText($iceFile, ($pass | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
Write-Host ''
Write-Host 'It works! The key is saved on this PC (locked to your Windows account).' -ForegroundColor Green
Write-Host 'You can close this window now and tell Copilot "done".'
if (-not $Ice) { Read-Host 'Press Enter to close' }
