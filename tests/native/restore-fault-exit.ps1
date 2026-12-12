param(
  [Parameter(Mandatory=$true)][string]$ProfileRoot,
  [Parameter(Mandatory=$true)][ValidatePattern('^[a-fA-F0-9]{32}$')][string]$ExpectedNonce,
  [Parameter(Mandatory=$true)][string]$Exe,
  [Parameter(Mandatory=$true)][string]$ExeSha256
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
function Same-Path([string]$Left, [string]$Right) {
  return [IO.Path]::GetFullPath(($Left -replace '^\\\\\?\\', '')) -ieq [IO.Path]::GetFullPath(($Right -replace '^\\\\\?\\', ''))
}
$root = (Resolve-Path -LiteralPath $ProfileRoot).Path
if ((Get-Content -LiteralPath (Join-Path $root '.pebblenote-validation') -Raw) -cne "PebbleNote native validation`n") { throw 'Validation marker mismatch' }
$receipt = Get-Content -LiteralPath (Join-Path $root 'restore-interruption.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$expectedExe = (Resolve-Path -LiteralPath $Exe).Path
if ($receipt.nonce -cne $ExpectedNonce -or !(Same-Path $receipt.profileRoot $root) -or !(Same-Path $receipt.exe $expectedExe) -or !(Same-Path $receipt.dataDir (Join-Path $root 'appdata/PebbleNote'))) { throw 'Fault receipt identity mismatch' }
if ((Get-FileHash -LiteralPath $expectedExe -Algorithm SHA256).Hash -ine $ExeSha256) { throw 'Validation executable changed' }
$owned = Get-Process -Id $receipt.pid
try {
  # Retain this exact OS process object before releasing the stage checkpoint.
  # WaitForExit and ExitCode subsequently use the acquired handle, not a reused PID.
  $null = $owned.Handle
  if ($owned.HasExited -or $owned.Path -ine $expectedExe) { throw 'Fault process executable mismatch' }
  $started = $owned.StartTime.ToUniversalTime()
  $startMs = [DateTimeOffset]::new($started).ToUnixTimeMilliseconds()
  if ($startMs -gt [long]$receipt.epochMs -or [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - [long]$receipt.epochMs -gt 15000) { throw 'Fault process start/receipt time mismatch' }
  $release = Join-Path $root '.restore-interruption-release'
  $temporaryRelease = Join-Path $root '.restore-interruption-release.tmp'
  $stream = [IO.File]::Open($temporaryRelease, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
  try {
    $bytes = [Text.Encoding]::UTF8.GetBytes($ExpectedNonce)
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Flush($true)
  } finally { $stream.Dispose() }
  [IO.File]::Move($temporaryRelease, $release)
  if (!$owned.WaitForExit(20000)) { throw 'Faulted process did not exit' }
  $result = @{ pid=$owned.Id; processStartUtc=$started.ToString('o'); processHandleAcquiredBeforeRelease=$true; exitCode=$owned.ExitCode; expectedExitCode=137 }
  $result | ConvertTo-Json -Compress
  if ($owned.ExitCode -ne 137) { throw "Fault process exited with unexpected code $($owned.ExitCode)" }
} finally { $owned.Dispose() }
