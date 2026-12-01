# 只编译仓库的实际产品 helper；不修改源码，不安装编译器，不修改用户环境。
[CmdletBinding()]
param([string]$Output = '')
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
if (-not $Output) { $Output = Join-Path $repo '.cache/windows-update/DeskCodeUpdater.exe' }
$Output = [IO.Path]::GetFullPath($Output)
$source = Join-Path $repo 'src/main/windows-updater/helper.c'
if (-not (Test-Path -LiteralPath $source)) { throw '未找到实际产品 helper.c，不能以测试替代品运行。' }
New-Item -ItemType Directory -Force -Path ([IO.Path]::GetDirectoryName($Output)) | Out-Null
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
if (-not (Test-Path -LiteralPath $vswhere)) { throw '需要 Visual Studio C++ 工具（公共 windows-latest 已预装）。也可先按产品构建约定生成 helper，再向测试传 --helper。' }
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vs) { throw '未找到 MSVC x64 C++ 编译工具。' }
$devcmd = Join-Path $vs 'Common7/Tools/VsDevCmd.bat'
$work = Join-Path ([IO.Path]::GetDirectoryName($Output)) 'msvc-build'
New-Item -ItemType Directory -Force -Path $work | Out-Null
# 路径以环境变量传入子 shell；临时环境不会污染调用者，更不会设置系统环境变量。
$prior = @{}
foreach ($key in @('DC_TEST_VS', 'DC_TEST_SOURCE', 'DC_TEST_OUTPUT', 'DC_TEST_WORK')) { $prior[$key] = [Environment]::GetEnvironmentVariable($key, 'Process') }
try {
  $env:DC_TEST_VS = $devcmd; $env:DC_TEST_SOURCE = $source; $env:DC_TEST_OUTPUT = $Output; $env:DC_TEST_WORK = $work
  & $env:ComSpec /d /s /c '"call "%DC_TEST_VS%" -arch=x64 -host_arch=x64 >nul && cd /d "%DC_TEST_WORK%" && cl.exe /nologo /std:c11 /O2 /utf-8 /DUNICODE /D_UNICODE "%DC_TEST_SOURCE%" /Fe:"%DC_TEST_OUTPUT%" /link /SUBSYSTEM:WINDOWS bcrypt.lib shell32.lib advapi32.lib"'
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $Output)) { throw "原生 helper 编译失败（$LASTEXITCODE）" }
  Write-Host "已编译实际产品 Windows helper：$Output"
} finally {
  foreach ($key in $prior.Keys) { [Environment]::SetEnvironmentVariable($key, $prior[$key], 'Process') }
}
