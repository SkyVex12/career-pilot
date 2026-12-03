param([string]$MakeNSIS = (Join-Path $env:LOCALAPPDATA 'tauri\NSIS\makensis.exe'))

# Exercise the installer code against a disposable Windows shortcut, including
# the upgrade path where the .lnk already exists and has its own arguments.
$ErrorActionPreference = 'Stop'
$work = (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid()))).FullName
$header = (Resolve-Path (Join-Path $PSScriptRoot '..\src-tauri\installer\calendar-shortcut.nsh')).Path
$fixture = Join-Path $work 'calendar-shortcut.nsi'
$program = Join-Path $work 'verify.exe'
$linkPath = Join-Path $work 'CoRuby.lnk'
try {
    $source = @'
Unicode true
Name "Calendar shortcut test"
RequestExecutionLevel user
SilentInstall silent
OutFile "${FIXTURE_DIR}\verify.exe"
!include "${SHORTCUT_HEADER}"
Section
  !insertmacro CoRubySetCalendarToastCLSID "$EXEDIR\CoRuby.lnk"
SectionEnd
'@
    Set-Content -LiteralPath $fixture -Value $source -Encoding utf8
    & $MakeNSIS /V2 "/DFIXTURE_DIR=$work" "/DSHORTCUT_HEADER=$header" $fixture
    if ($LASTEXITCODE -ne 0) { throw 'Could not build the NSIS shortcut test.' }

    $wsh = New-Object -ComObject WScript.Shell
    $link = $wsh.CreateShortcut($linkPath)
    $link.TargetPath = $program
    $link.Arguments = '--saved-argument'
    $link.Save()

    $shell = New-Object -ComObject Shell.Application
    $expected = [guid]'B3E747B8-E775-4979-A5D7-8EF54F06AB53'
    foreach ($run in 1, 2) {
        $process = Start-Process -FilePath $program -ArgumentList '/S' -WindowStyle Hidden -Wait -PassThru
        if ($process.ExitCode -ne 0) { throw "Shortcut test exited with $($process.ExitCode)." }
        $item = $shell.Namespace($work).ParseName('CoRuby.lnk')
        $actual = $item.ExtendedProperty('System.AppUserModel.ToastActivatorCLSID')
        if ([guid]$actual -ne $expected) { throw "Unexpected toast activator on pass $run." }
        $saved = $wsh.CreateShortcut($linkPath)
        if ($saved.TargetPath -ne $program -or $saved.Arguments -ne '--saved-argument') {
            throw 'The shortcut target or its arguments changed.'
        }
    }
    Write-Output 'Verified the calendar toast activator on the Windows shortcut across two installations.'
} finally {
    foreach ($file in $linkPath, $program, $fixture) {
        if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file }
    }
    [IO.Directory]::Delete($work)
}
