# Authenticode 서명 — tauri.conf 의 bundle.windows.signCommand 로 호출된다(파일 하나씩, %1).
# release.yml 이 서명 시크릿이 있을 때만 이 명령을 설정에 넣는다. 로컬 빌드에서는 쓰이지 않는다.
#
# 모드(환경 변수 WINDOWS_SIGN_MODE):
#   signtool : 클라우드 HSM 클라이언트(예: DigiCert KeyLocker KSP)가 인증서를 Windows 인증서 저장소에
#              연결해 둔 상태에서 signtool 로 서명한다. 필요: WINDOWS_SIGN_CERT_SHA1
#   command  : 공급자 전용 도구(예: SSL.com eSigner CodeSignTool)를 그대로 부른다.
#              필요: WINDOWS_SIGN_COMMAND — 파일 경로 자리에 {file} 을 쓴 명령줄
# 공통: WINDOWS_SIGN_TIMESTAMP_URL (기본 http://timestamp.digicert.com) — RFC 3161 타임스탬프
param([Parameter(Mandatory = $true)][string]$File)
$ErrorActionPreference = "Stop"

$mode = $env:WINDOWS_SIGN_MODE
$ts = if ($env:WINDOWS_SIGN_TIMESTAMP_URL) { $env:WINDOWS_SIGN_TIMESTAMP_URL } else { "http://timestamp.digicert.com" }
if (-not (Test-Path -LiteralPath $File)) { throw "sign: file not found: $File" }

function Find-SignTool {
  $cmd = Get-Command signtool.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $kits = Join-Path ${env:ProgramFiles(x86)} "Windows Kits\10\bin"
  $hit = Get-ChildItem -Path $kits -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -match "\\x64\\" } | Sort-Object FullName -Descending | Select-Object -First 1
  if (-not $hit) { throw "sign: signtool.exe not found (Windows SDK)" }
  return $hit.FullName
}

switch ($mode) {
  "signtool" {
    if (-not $env:WINDOWS_SIGN_CERT_SHA1) { throw "sign: WINDOWS_SIGN_CERT_SHA1 is required for signtool mode" }
    $signtool = Find-SignTool
    & $signtool sign /sha1 $env:WINDOWS_SIGN_CERT_SHA1 /fd sha256 /tr $ts /td sha256 /d "GuseokMemo" $File
    if ($LASTEXITCODE -ne 0) { throw "sign: signtool failed ($LASTEXITCODE) for $File" }
  }
  "command" {
    if (-not $env:WINDOWS_SIGN_COMMAND) { throw "sign: WINDOWS_SIGN_COMMAND is required for command mode" }
    $line = $env:WINDOWS_SIGN_COMMAND.Replace("{file}", '"' + $File + '"')
    & cmd.exe /d /c $line
    if ($LASTEXITCODE -ne 0) { throw "sign: custom sign command failed ($LASTEXITCODE) for $File" }
  }
  default { throw "sign: unknown WINDOWS_SIGN_MODE '$mode' (signtool|command)" }
}

# 서명 결과 확인 — 유효한 Authenticode 서명이 아니면 빌드를 멈춘다.
$sig = Get-AuthenticodeSignature -LiteralPath $File
if ($sig.Status -ne "Valid") { throw "sign: signature status '$($sig.Status)' for $File" }
Write-Host "signed: $File ($($sig.SignerCertificate.Subject))"
