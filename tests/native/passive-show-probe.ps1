param(
  [Parameter(Mandatory=$true)][string]$Root,
  [ValidateSet('compile','sentinel','target')][string]$Role = 'compile',
  [ValidateSet('none','unprotected','cbt','style','windowpos')][string]$Mode = 'none'
)
$ErrorActionPreference = 'Stop'
$probeRoot = [IO.Path]::GetFullPath($Root)
if ([IO.File]::ReadAllText((Join-Path $probeRoot '.pebblenote-validation')) -cne "PebbleNote native validation`n") { throw 'Exact owned diagnostic marker required' }
$assembly = Join-Path $probeRoot 'passive-show-probe.dll'
if ($Role -eq 'compile') {
  if ([IO.File]::Exists($assembly)) { throw 'Do not overwrite an existing probe assembly' }
  Add-Type -Path (Join-Path $PSScriptRoot 'passive-show-probe.cs') -OutputAssembly $assembly
  exit 0
}
Add-Type -Path $assembly
$prefix = if ($Role -eq 'sentinel') { 'sentinel' } else { $Mode }
[PassiveShowProbe]::Run($Role, $Mode, (Join-Path $probeRoot ($prefix + '.control.txt')), (Join-Path $probeRoot ($prefix + '.jsonl')))
