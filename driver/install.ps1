<#
Registers the Cardboard driver with SteamVR and lets SteamVR start without a
real headset. Run from the driver folder, in PowerShell, with SteamVR closed:

    .\install.ps1            # install
    .\install.ps1 -Uninstall # undo

Needs cardboard\bin\win64\driver_cardboard.dll (build it first, or download the
"cardboard-driver" artifact from the GitHub Actions run and unzip it into
driver\cardboard).
#>
param([switch]$Uninstall)
$ErrorActionPreference = "Stop"

$driverDir = Join-Path $PSScriptRoot "cardboard"
$dll = Join-Path $driverDir "bin\win64\driver_cardboard.dll"

# --- find Steam and SteamVR
$steam = (Get-ItemProperty "HKCU:\Software\Valve\Steam" -ErrorAction SilentlyContinue).SteamPath
if (-not $steam) { throw "Could not find Steam in the registry." }
$steam = $steam -replace "/", "\"
$vrpathreg = Join-Path $steam "steamapps\common\SteamVR\bin\win64\vrpathreg.exe"
if (-not (Test-Path $vrpathreg)) {
    throw "vrpathreg.exe not found at $vrpathreg. Install SteamVR from Steam (it is under Tools), or it is in another Steam library."
}
if (Get-Process vrserver, vrmonitor, vrcompositor -ErrorAction SilentlyContinue) {
    throw "SteamVR is running. Close it first."
}

$cfg = Join-Path $steam "config\steamvr.vrsettings"

function Read-Settings {
    if (Test-Path $cfg) { return Get-Content $cfg -Raw | ConvertFrom-Json }
    return [pscustomobject]@{}
}
function Write-Settings($obj) {
    $json = $obj | ConvertTo-Json -Depth 20
    [System.IO.File]::WriteAllText($cfg, $json, (New-Object System.Text.UTF8Encoding($false)))
}

if ($Uninstall) {
    & $vrpathreg removedriver $driverDir
    $s = Read-Settings
    if ($s.steamvr) {
        foreach ($k in "forcedDriver", "activateMultipleDrivers", "requireHmd") {
            $s.steamvr.PSObject.Properties.Remove($k)
        }
        Write-Settings $s
    }
    Write-Host "Uninstalled. (steamvr.vrsettings: removed forcedDriver, activateMultipleDrivers, requireHmd)"
    return
}

if (-not (Test-Path $dll)) { throw "Missing $dll - build the driver first." }

& $vrpathreg adddriver $driverDir

# Let SteamVR run with only this driver and no physical headset.
if (Test-Path $cfg) {
    Copy-Item $cfg "$cfg.bak-cardboard" -Force
    Write-Host "Backed up settings to $cfg.bak-cardboard"
}
$s = Read-Settings
if (-not $s.steamvr) { $s | Add-Member -NotePropertyName steamvr -NotePropertyValue ([pscustomobject]@{}) }
$want = [ordered]@{ forcedDriver = "cardboard"; activateMultipleDrivers = $true; requireHmd = $false }
foreach ($k in $want.Keys) {
    if ($s.steamvr.PSObject.Properties[$k]) { $s.steamvr.$k = $want[$k] }
    else { $s.steamvr | Add-Member -NotePropertyName $k -NotePropertyValue $want[$k] }
}
Write-Settings $s

Write-Host ""
Write-Host "Done. Registered: $driverDir"
& $vrpathreg show
Write-Host ""
Write-Host "Next: run host.py with --source screen, then start SteamVR."
Write-Host "(If you also use a real headset, run .\install.ps1 -Uninstall first.)"
