param(
    [ValidatePattern('^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+$')]
    [string] $Server = 'root@82.147.89.194',
    [ValidateNotNullOrEmpty()]
    [string] $TestPattern = '^TestGetHedgeSession_',
    [string] $GoPath
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (!$GoPath) {
    $command = Get-Command go.exe -ErrorAction SilentlyContinue
    if ($command) { $GoPath = $command.Source }
    else { $GoPath = Join-Path $env:TEMP 'sis-go-1.25.0\go\bin\go.exe' }
}
if (!(Test-Path -LiteralPath $GoPath)) { throw 'Install Go or pass -GoPath.' }

$runId = [guid]::NewGuid().ToString('N')
$stage = Join-Path $env:TEMP "sis-integration-$runId"
$remoteBundle = "/root/sis-integration-$runId.tar.gz"
New-Item -ItemType Directory -Path $stage | Out-Null
$oldGoOS, $oldGoArch, $oldCgo = $env:GOOS, $env:GOARCH, $env:CGO_ENABLED
Push-Location $root
try {
    $env:GOOS = 'linux'
    $env:GOARCH = 'amd64'
    $env:CGO_ENABLED = '0'
    & $GoPath test -c -tags integration -o (Join-Path $stage 'api-gateway.test') ./services/api-gateway
    if ($LASTEXITCODE -ne 0) { throw 'Could not build integration tests.' }

    $minimumPasses = 1
    if ($TestPattern -eq '^TestGetHedgeSession_') { $minimumPasses = 4 }
    [IO.File]::WriteAllText((Join-Path $stage 'test-pattern.txt'), $TestPattern)
    [IO.File]::WriteAllText((Join-Path $stage 'minimum-passes.txt'), [string]$minimumPasses)
    $archive = Join-Path $stage 'run.tar.gz'
    & tar.exe -czf $archive -C $stage api-gateway.test test-pattern.txt minimum-passes.txt -C $root migrations
    if ($LASTEXITCODE -ne 0) { throw 'Could not package the test run.' }

    & scp.exe -o BatchMode=yes -o StrictHostKeyChecking=yes $archive "${Server}:$remoteBundle"
    if ($LASTEXITCODE -ne 0) { throw 'Could not upload the test bundle.' }

    Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'sis-test-stand.sh') |
        ssh.exe -o BatchMode=yes -o StrictHostKeyChecking=yes $Server "tr -d '\r' | bash -s -- '$remoteBundle'"
    if ($LASTEXITCODE -ne 0) { throw 'Integration tests failed or were skipped.' }
} finally {
    $env:GOOS, $env:GOARCH, $env:CGO_ENABLED = $oldGoOS, $oldGoArch, $oldCgo
    Pop-Location
    if ((Test-Path -LiteralPath $stage) -and (Resolve-Path -LiteralPath $stage).Path -eq (Join-Path (Resolve-Path -LiteralPath $env:TEMP).Path "sis-integration-$runId")) {
        Remove-Item -LiteralPath $stage -Recurse -Force
    }
}
