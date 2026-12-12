param(
  [Parameter(Mandatory=$true)][ValidateSet('Capture','Enable','Restore')][string]$Mode,
  [Parameter(Mandatory=$true)][string]$SnapshotPath
)

# Temporary input-profile registration only: no Install-Language, capabilities,
# display-language override, input default override, or keyboard injection.
# Run Enable only during the native UI owner's turn, then Restore in cleanup.
$ErrorActionPreference = 'Stop'
function Read-NativeLanguages {
  @(foreach ($entry in (Get-WinUserLanguageList)) {
    [ordered]@{ languageTag=$entry.LanguageTag; inputMethodTips=@($entry.InputMethodTips); spellchecking=$entry.Spellchecking; handwriting=$entry.Handwriting }
  })
}
function Compare-NativeLanguages($left, $right) {
  ($left | ConvertTo-Json -Depth 6 -Compress) -ceq ($right | ConvertTo-Json -Depth 6 -Compress)
}
$nativeSnapshotPath = [IO.Path]::GetFullPath($SnapshotPath)
if ($Mode -eq 'Capture') {
  if (Test-Path -LiteralPath $nativeSnapshotPath) { throw 'Refusing to overwrite the original language snapshot' }
  $nativeSnapshot = [ordered]@{ capturedAt=(Get-Date).ToUniversalTime().ToString('o'); languages=@(Read-NativeLanguages) }
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($nativeSnapshotPath)) | Out-Null
  [IO.File]::WriteAllText($nativeSnapshotPath, ($nativeSnapshot | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
  $nativeSnapshot | ConvertTo-Json -Depth 6
  exit 0
}
$nativeSnapshot = Get-Content -LiteralPath $nativeSnapshotPath -Raw -Encoding UTF8 | ConvertFrom-Json
if (!$nativeSnapshot.languages -or !$nativeSnapshot.capturedAt) { throw 'Invalid original language snapshot' }
if ($Mode -eq 'Enable') {
  $nativeCurrent = @(Read-NativeLanguages)
  if (!(Compare-NativeLanguages $nativeCurrent $nativeSnapshot.languages)) { throw 'Language state changed since capture; refusing to overwrite another actor changes' }
  $nativeUpdated = Get-WinUserLanguageList
  foreach ($nativeTag in @('ja-JP','zh-CN')) {
    if (!(@($nativeUpdated.LanguageTag) -contains $nativeTag)) {
      foreach ($nativeEntry in (New-WinUserLanguageList -Language $nativeTag)) { $nativeUpdated.Add($nativeEntry) }
    }
  }
  Set-WinUserLanguageList -LanguageList $nativeUpdated -Force
} else {
  $nativeRestored = New-WinUserLanguageList -Language $nativeSnapshot.languages[0].languageTag
  $nativeRestored.Clear()
  foreach ($nativeSaved in $nativeSnapshot.languages) {
    $nativeEntry = (New-WinUserLanguageList -Language $nativeSaved.languageTag)[0]
    $nativeEntry.InputMethodTips.Clear()
    foreach ($nativeTip in $nativeSaved.inputMethodTips) { $nativeEntry.InputMethodTips.Add([string]$nativeTip) }
    $nativeEntry.Spellchecking = [bool]$nativeSaved.spellchecking
    $nativeEntry.Handwriting = [bool]$nativeSaved.handwriting
    $nativeRestored.Add($nativeEntry)
  }
  Set-WinUserLanguageList -LanguageList $nativeRestored -Force
  if (!(Compare-NativeLanguages @(Read-NativeLanguages) $nativeSnapshot.languages)) { throw 'Restored language list does not match the original snapshot' }
}
[ordered]@{ mode=$Mode; at=(Get-Date).ToUniversalTime().ToString('o'); languages=@(Read-NativeLanguages) } | ConvertTo-Json -Depth 6
