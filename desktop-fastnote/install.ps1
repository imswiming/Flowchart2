# Installs (or updates) the desktop fast-note app on this PC.
#   Easiest: double-click install.cmd (it uses -ExecutionPolicy Bypass and keeps the window open).
# It copies the app to a local folder (node_modules must not live in Google Drive),
# downloads what it needs (needs Node.js: https://nodejs.org), and adds a Start Menu
# shortcut. Run it again any time to update.
param([switch]$SkipShortcuts)
$ErrorActionPreference = 'Stop'
$log = Join-Path $env:TEMP 'flowchart-fast-note-install.log'
try { Start-Transcript -Path $log -Force | Out-Null } catch { }
$failed = $false
try {
    $src = $PSScriptRoot
    $dest = Join-Path $env:LOCALAPPDATA 'FlowchartFastNote'

    if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
        Write-Host 'Node.js is needed first - install it from https://nodejs.org, then run this again.' -ForegroundColor Red
        throw 'stop'
    }

    # An older copy still running would keep showing the old version (and a new start
    # just hands over to it) - stop it first.
    Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ExecutablePath -and $_.ExecutablePath -like "$dest*" } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 800

    New-Item -ItemType Directory -Force -Path $dest | Out-Null
    foreach ($f in 'main.js', 'preload.js', 'box.html', 'box.js', 'button.html', 'package.json') { Copy-Item (Join-Path $src $f) $dest -Force }
    Copy-Item (Join-Path $src 'lib') $dest -Recurse -Force

    Push-Location $dest
    try {
        npm install --no-audit --no-fund --loglevel=error
        # Some setups skip Electron's own download step - make sure the program is there.
        if (-not (Test-Path 'node_modules\electron\dist\electron.exe')) { node node_modules\electron\install.js }
    } finally { Pop-Location }

    $exe = Join-Path $dest 'node_modules\electron\dist\electron.exe'
    if (-not (Test-Path $exe)) { Write-Host 'Electron did not download - check your connection and run this again.' -ForegroundColor Red; throw 'stop' }

    if (-not $SkipShortcuts) {
        $shell = New-Object -ComObject WScript.Shell
        $link = $shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Programs')) 'Flowchart fast note.lnk'))
        $link.TargetPath = $exe
        $link.Arguments = '.'
        $link.WorkingDirectory = $dest
        $link.Description = 'Quick notes into the flowchart app'
        $link.Save()
    }

    # Start the new version now.
    Start-Process -FilePath $exe -ArgumentList '.' -WorkingDirectory $dest

    Write-Host ''
    Write-Host 'Installed. Start "Flowchart fast note" from the Start Menu.' -ForegroundColor Green
    Write-Host 'First run: it asks for your Project URL, key and Sync ID (copy them from the Cloud Sync menu on the website).'
    Write-Host 'Then: Ctrl+Alt+N, or the floating button, from any program. Tray icon > Start with Windows to keep it running.'
} catch {
    $failed = $true
    if ($_.Exception.Message -ne 'stop') { Write-Host ('Something went wrong: ' + $_.Exception.Message) -ForegroundColor Red }
} finally {
    try { Stop-Transcript | Out-Null } catch { }
    Write-Host ''
    if ($failed) { Write-Host ('Not finished. Details were saved to: ' + $log) -ForegroundColor Yellow }
    # Keeps this window open so the messages can be read.
    Read-Host 'Press Enter to close this window'
}
