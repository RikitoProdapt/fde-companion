$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
$version = (Get-Content (Join-Path $projectRoot "package.json") -Raw | ConvertFrom-Json).version
$releaseRoot = Join-Path (Split-Path -Parent $projectRoot) "releases"
$packageName = "FDE-Traning-Companion-v$version"
$staging = Join-Path $releaseRoot ($packageName + "-" + [Guid]::NewGuid().ToString("N"))
$packageRoot = Join-Path $staging $packageName
$zip = Join-Path $releaseRoot ($packageName + ".zip")
New-Item -ItemType Directory -Path $packageRoot -Force | Out-Null
$files = @("package.json", "package-lock.json", "Start.cmd", "README.md", "DISTRIBUTION.md", "AGENTS.md", "DESIGN.md", "index.html", "tsconfig.json", "vite.config.ts", ".env.example", ".gitignore")
$folders = @("server", "src", "public", "docs", "extension", "scripts", "tests", "dist")
if (-not (Test-Path -LiteralPath (Join-Path $projectRoot "dist/index.html"))) { throw "Run npm.cmd run build first." }
foreach ($entry in ($files + $folders)) {
    Copy-Item -LiteralPath (Join-Path $projectRoot $entry) -Destination $packageRoot -Recurse
}
Compress-Archive -LiteralPath $packageRoot -DestinationPath $zip -CompressionLevel Optimal -Force
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead($zip)
try {
    $entries = @($archive.Entries | Where-Object { $_.Name })
    foreach ($entry in $entries) {
        $relative = $entry.FullName.Replace('\', '/').Substring($packageName.Length + 1)
        $top = $relative.Split('/')[0]
        if ($top -notin ($files + $folders)) { throw "Unexpected archive entry: $relative" }
        $local = Join-Path $packageRoot $relative
        $stream = $entry.Open()
        try {
            $sha = [Security.Cryptography.SHA256]::Create()
            try { $actual = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
            finally { $sha.Dispose() }
        } finally { $stream.Dispose() }
        if ($actual -ne (Get-FileHash -LiteralPath $local -Algorithm SHA256).Hash) { throw "Archive content mismatch: $relative" }
    }
    $expectedCount = @(Get-ChildItem -LiteralPath $packageRoot -File -Recurse -Force).Count
    if ($entries.Count -ne $expectedCount) { throw "Archive file count mismatch." }
    Write-Output ("Verified {0} files: {1}" -f $entries.Count, $zip)
} finally { $archive.Dispose() }
$resolved = [IO.Path]::GetFullPath($staging)
$allowed = [IO.Path]::GetFullPath($releaseRoot) + [IO.Path]::DirectorySeparatorChar
if (-not $resolved.StartsWith($allowed, [StringComparison]::OrdinalIgnoreCase)) { throw "Invalid staging path." }
for ($attempt = 0; $attempt -lt 4; $attempt++) {
    try { Remove-Item -LiteralPath $resolved -Recurse -Force; break }
    catch {
        if ($attempt -eq 3) { throw }
        Start-Sleep -Milliseconds 500
    }
}
Write-Output ("Size: {0:N1} MB" -f ((Get-Item -LiteralPath $zip).Length / 1MB))
