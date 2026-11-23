param([switch]$NoBrowser, [string]$NodePath = "node.exe")
$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
$appUrl = "http://127.0.0.1:4318"
$launchMutex = [System.Threading.Mutex]::new($false, "Local\FDETraningCompanion.Launch")
$ownsMutex = $false
try {
    try { $ownsMutex = $launchMutex.WaitOne(0) }
    catch [System.Threading.AbandonedMutexException] { $ownsMutex = $true }
    if (-not $ownsMutex) { exit 0 }
    function Get-AppState {
        try { Invoke-RestMethod -Uri "$appUrl/api/bootstrap" -TimeoutSec 2 }
        catch { $null }
    }
    $appState = Get-AppState
    if (-not $appState) {
        $logFolder = Join-Path $projectRoot ".cache"
        New-Item -ItemType Directory -Path $logFolder -Force | Out-Null
        $serverScript = Join-Path $PSScriptRoot "desktop-server.mjs"
        $serverProcess = Start-Process -FilePath $NodePath -ArgumentList @('"' + $serverScript + '"') -WorkingDirectory $projectRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logFolder "desktop-server.log") -RedirectStandardError (Join-Path $logFolder "desktop-server-error.log")
        $deadline = [DateTime]::UtcNow.AddSeconds(60)
        while (-not $appState -and [DateTime]::UtcNow -lt $deadline) {
            if ($serverProcess.HasExited) { throw "Server exited. See .cache/desktop-server-error.log." }
            Start-Sleep -Milliseconds 300
            $appState = Get-AppState
        }
        if (-not $appState) { throw "Server startup timed out. See .cache/desktop-server-error.log." }
    }
    $expectedExtension = [System.IO.Path]::GetFullPath((Join-Path $projectRoot "extension"))
    if (-not $appState.extensionPath -or [System.IO.Path]::GetFullPath($appState.extensionPath) -ne $expectedExtension) {
        throw "Port 4318 is used by another application."
    }
    if (-not $NoBrowser) { Start-Process $appUrl }
} catch {
    if ($NoBrowser) { throw }
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.MessageBox]::Show($_.Exception.Message, "FDE Traning Companion") | Out-Null
    exit 1
} finally {
    if ($ownsMutex) { $launchMutex.ReleaseMutex() }
    $launchMutex.Dispose()
}
