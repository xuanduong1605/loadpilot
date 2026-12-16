# Run from the repository root against a dedicated disposable PostgreSQL test database.
[CmdletBinding()]
param([switch]$Repeat, [switch]$Offline)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $env:TEST_DATABASE_URL -or -not $env:TEST_DATABASE_USER -or -not $env:TEST_DATABASE_PASSWORD) {
    throw 'Set TEST_DATABASE_URL, TEST_DATABASE_USER and TEST_DATABASE_PASSWORD for a disposable test database.'
}
$names = 'TEMP','TMP','TEST_NODE_EXECUTABLE','TEST_VALIDATOR_SCRIPT','TEST_K6_EXECUTABLE','SCENARIO_NODE_EXECUTABLE','SCENARIO_VALIDATOR_SCRIPT'
$previous = @{}
foreach ($name in $names) { $previous[$name] = [Environment]::GetEnvironmentVariable($name) }
Push-Location $root
try {
    $env:TEMP = (New-Item -ItemType Directory -Force -Path 'apps/platform/target/native-tmp').FullName
    $env:TMP = $env:TEMP
    $env:TEST_NODE_EXECUTABLE = (Get-Command node.exe).Source
    $env:TEST_K6_EXECUTABLE = (Get-Command k6.exe).Source
    $env:TEST_VALIDATOR_SCRIPT = (Resolve-Path 'apps/platform/validator/validate.cjs').Path
    $env:SCENARIO_NODE_EXECUTABLE = $env:TEST_NODE_EXECUTABLE
    $env:SCENARIO_VALIDATOR_SCRIPT = $env:TEST_VALIDATOR_SCRIPT
    $options = @('-f', 'apps/platform/pom.xml', 'verify')
    if ($Offline) { $options += '-o' }
    $passes = if ($Repeat) { 2 } else { 1 }
    for ($pass = 1; $pass -le $passes; $pass++) {
        Write-Host "Platform verification pass $pass of $passes"
        mvn.cmd @options
        if ($LASTEXITCODE -ne 0) { throw "Platform verification failed on pass $pass" }
    }
} finally {
    Pop-Location
    foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $previous[$name]) }
}
