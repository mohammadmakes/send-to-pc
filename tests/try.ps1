# Installs the setup file, opens the app, sends a file, updates the app, and uninstalls it.
# For a PC without Send to PC, such as the one GitHub uses: it removes the installed app and its login.
param([string]$Setup, [string]$Version)
$ErrorActionPreference = 'Stop'
$app = "$env:LOCALAPPDATA\Programs\Send to PC"; $data = "$env:USERPROFILE\.send-to-pc"
if ((Test-Path $app) -or (Test-Path $data)) { throw 'Send to PC is already on this PC. Nothing was changed.' }
$Setup = (Resolve-Path $Setup).Path
$env:SENDTOPC_HOST = '127.0.0.1'; $env:SENDTOPC_UPDATES = 'http://127.0.0.1:8160'

function Wait-Until($What, [scriptblock]$Check, $Seconds = 60) {
  foreach ($i in 1..($Seconds * 2)) { try { $r = & $Check; if ($r) { "ok: $What" | Out-Host; return $r } } catch { }; Start-Sleep -Milliseconds 500 }
  Get-Process 'Send to PC', node, msedge -ErrorAction SilentlyContinue | Format-Table Id, ProcessName, MainWindowTitle | Out-Host
  throw "did not happen: $What"
}
function Get-Phone { (Invoke-WebRequest 'http://127.0.0.1:8080/' -UseBasicParsing -TimeoutSec 3).StatusCode -eq 200 }
function Get-Window { Get-Process msedge -ErrorAction SilentlyContinue | Where-Object MainWindowTitle -eq 'Send to PC' }

Start-Process $Setup -ArgumentList '/S' -Wait
$got = (Get-Item "$app\Send to PC.exe").VersionInfo.FileVersion
if ($got -ne "$Version.0") { throw "installed version is '$got', expected '$Version.0'" }
if (-not (Test-Path "$([Environment]::GetFolderPath('Desktop'))\Send to PC.lnk")) { throw 'no Desktop icon' }

Start-Process "$app\Send to PC.exe"
Wait-Until 'the window opens' { Get-Window } | Out-Null
Wait-Until 'phones can connect' { Get-Phone } | Out-Null
$config = Get-Content "$data\config.json" -Raw | ConvertFrom-Json
Invoke-WebRequest 'http://127.0.0.1:8080/api/login' -Method Post -Body (@{ username = $config.username; password = $config.password } | ConvertTo-Json) -UseBasicParsing -SessionVariable phone | Out-Null
Invoke-WebRequest 'http://127.0.0.1:8080/api/upload' -Method Post -Body ([byte[]]::new(3000000)) -Headers @{ 'X-File-Name' = 'photo.jpg' } -WebSession $phone -UseBasicParsing | Out-Null
if ((Get-Item "$($config.folder)\photo.jpg").Length -ne 3000000) { throw 'the file did not arrive whole' }
'ok: a file arrives'

$server = Start-Process node -ArgumentList "`"$PSScriptRoot\updates.mjs`"", "`"$Setup`"" -PassThru -WindowStyle Hidden
$first = (Get-Process 'Send to PC').Id
$edge = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -match '--app=http://127\.0\.0\.1' } | Select-Object -First 1
if ($edge.CommandLine -notmatch '--app=(http://127\.0\.0\.1:\d+)/\?k=([0-9a-f]+)') { throw 'no dashboard address' }
$base = $Matches[1]; $headers = @{ 'X-Key' = $Matches[2] }
Wait-Until 'the new version is found' { (Invoke-RestMethod "$base/check-update" -Method Post -Headers $headers -Body '{}').latest -eq '99.0.0' } | Out-Null
Invoke-RestMethod "$base/update" -Method Post -Headers $headers -Body '{}' | Out-Null
Wait-Until 'the app updates and opens again' { $p = Get-Process 'Send to PC'; $p -and $p.Id -ne $first -and (Get-Window) -and (Get-Phone) } | Out-Null
if ((Get-Content "$data\config.json" -Raw | ConvertFrom-Json).password -cne $config.password) { throw 'the update changed the password' }
$server | Stop-Process

Start-Process "$app\Uninstall.exe" -ArgumentList '/S' -Wait
Wait-Until 'uninstall removes the app' { -not (Test-Path $app) -and -not (Test-Path $data) -and -not (Get-Process 'Send to PC' -ErrorAction SilentlyContinue) } 30 | Out-Null
if (-not (Test-Path "$($config.folder)\photo.jpg")) { throw 'uninstall removed a received file' }
'All good.'
