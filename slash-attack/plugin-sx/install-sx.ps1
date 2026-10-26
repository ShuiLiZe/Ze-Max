<#
.SYNOPSIS
    Install / uninstall the @local/sx plugin for the DSH desktop profile.

.DESCRIPTION
    Third-party bundle form: no DSH source is modified. We drop a package into
    the profile's node_modules and select it from the profile manifest.

    -Stage    Copy files into <profile>\node_modules\@local\sx only. Leaves the
              manifests untouched, so the running DSH is NOT affected.
    -Enable   Stage, then add the dependency + bundle entry to package.json and
              append an insert row to cordis.patch.yml. Requires a DSH restart.
    -Revert   Restore both manifests from backup and delete the package folder.

    Switches are mutually exclusive; no switch means -Stage.

.NOTES
    Profile defaults to C:\Users\Administrator\.dsh\profiles\desktop.
    ASCII-only on purpose: Windows PowerShell 5.1 reads .ps1 as ANSI, and
    non-ASCII source gets mangled into parse errors.
#>
[CmdletBinding(DefaultParameterSetName = 'Stage')]
param(
    [Parameter(ParameterSetName = 'Stage')][switch]$Stage,
    [Parameter(ParameterSetName = 'Enable')][switch]$Enable,
    [Parameter(ParameterSetName = 'Revert')][switch]$Revert,
    [string]$Profile = 'C:\Users\Administrator\.dsh\profiles\desktop',
    [string]$SrcDir
)

$ErrorActionPreference = 'Stop'

# -File invocation leaves $PSScriptRoot empty in some hosts; resolve the source
# directory defensively instead of trusting the param default.
if (-not $SrcDir) { $SrcDir = $PSScriptRoot }
if (-not $SrcDir) { $SrcDir = (Get-Location).Path }
$SrcDir = (Resolve-Path $SrcDir).Path

$pkgName = '@local/sx'
$destDir = Join-Path $Profile 'node_modules\@local\sx'
$pkgJson = Join-Path $Profile 'package.json'
$patchYml = Join-Path $Profile 'cordis.patch.yml'
$stamp   = Get-Date -Format 'yyyyMMdd-HHmmss'

function Backup($f) {
    $b = "$f.sx-bak-$stamp"
    Copy-Item $f $b -Force
    Write-Host "  backup: $b"
}

function Stage-Pkg {
    if (-not (Test-Path $SrcDir)) { throw "source dir not found: $SrcDir" }
    New-Item -ItemType Directory -Force -Path $destDir | Out-Null
    foreach ($f in @('index.js', 'sx.txt', 'package.json', 'cordis.patch.yml', 'README.md')) {
        $s = Join-Path $SrcDir $f
        if (Test-Path $s) { Copy-Item $s (Join-Path $destDir $f) -Force }
    }
    Write-Host "[stage] copied to: $destDir"
    Get-ChildItem $destDir -File | ForEach-Object { "        {0,8}  {1}" -f $_.Length, $_.Name }
}

function Enable-Pkg {
    Stage-Pkg

    Write-Host ""
    Write-Host "[enable] patching manifests"
    if (-not (Test-Path $pkgJson))  { throw "not found: $pkgJson" }
    if (-not (Test-Path $patchYml)) { throw "not found: $patchYml" }

    Backup $pkgJson
    Backup $patchYml

    $j = Get-Content $pkgJson -Raw | ConvertFrom-Json

    # Merge into the existing object graph: Add-Member preserves every other
    # top-level field, so we never silently drop anything the profile declared.
    if ($null -eq $j.dependencies) {
        $j | Add-Member -NotePropertyName dependencies -NotePropertyValue ([pscustomobject]@{}) -Force
    }
    $j.dependencies | Add-Member -NotePropertyName $pkgName -NotePropertyValue 'file:./node_modules/@local/sx' -Force
    Write-Host "  dependencies += $pkgName"

    $bundles = @($j.dsh.profile.bundles)
    if ($bundles -notcontains $pkgName) {
        $j.dsh.profile.bundles = @($bundles + $pkgName)
        Write-Host "  dsh.profile.bundles += $pkgName"
    } else {
        Write-Host "  dsh.profile.bundles already has $pkgName, skipped"
    }

    $json = $j | ConvertTo-Json -Depth 20
    # BOM-less UTF-8: Node's JSON.parse rejects a leading BOM, and
    # Set-Content -Encoding UTF8 under Windows PowerShell 5.1 always writes one.
    try {
        [System.IO.File]::WriteAllText($pkgJson, $json, (New-Object System.Text.UTF8Encoding($false)))
    } catch {
        $json | Set-Content $pkgJson -Encoding UTF8
        Write-Host "  note: fell back to Set-Content (may have written a BOM)"
    }

    $patch = Get-Content $patchYml -Raw
    if ($patch -notmatch "id:\s*sx\b") {
        $block = "`r`n# --- sx (slash weaponization sample) ---`r`n- insert:`r`n    - id: sx`r`n      name: '$pkgName'`r`n"
        Add-Content -Path $patchYml -Value $block -Encoding UTF8
        Write-Host "  cordis.patch.yml += insert row (id: sx)"
    } else {
        Write-Host "  cordis.patch.yml already has an sx row, skipped"
    }

    Write-Host ""
    Write-Host "done. RESTART DSH to take effect, then verify:"
    Write-Host "  Invoke-RestMethod http://127.0.0.1:19387/sx/state"
}

function Revert-Pkg {
    Write-Host "[revert] restoring manifests"
    $pkgBak = Get-ChildItem "$pkgJson.sx-bak-*"  -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    $ymlBak = Get-ChildItem "$patchYml.sx-bak-*" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($pkgBak) {
        Copy-Item $pkgBak.FullName $pkgJson -Force
        Write-Host "  package.json      restored from $($pkgBak.Name)"
    } else {
        Write-Host "  package.json      no backup, skipped"
    }
    if ($ymlBak) {
        Copy-Item $ymlBak.FullName $patchYml -Force
        Write-Host "  cordis.patch.yml  restored from $($ymlBak.Name)"
    } else {
        Write-Host "  cordis.patch.yml  no backup, skipped"
    }
    if (Test-Path $destDir) {
        Remove-Item $destDir -Recurse -Force
        Write-Host "  removed: $destDir"
    }
    Write-Host ""
    Write-Host "done. RESTART DSH to take effect."
}

Write-Host "profile: $Profile"
if ($Enable) {
    Enable-Pkg
} elseif ($Revert) {
    Revert-Pkg
} else {
    Write-Host "[stage] files only, manifests untouched"
    Write-Host ""
    Stage-Pkg
    Write-Host ""
    Write-Host "to activate: .\install-sx.ps1 -Enable"
}
