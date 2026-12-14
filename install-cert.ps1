# =============================================================================
#  제이원아이티 업무지원(PMS) - HTTPS 자체 서명 인증서 신뢰 등록
# -----------------------------------------------------------------------------
#  증상: 브라우저 콘솔에 아래 오류가 뜨고 화면 버튼(항목 추가, 역할 지정 등)이 동작하지 않음
#        net::ERR_CERT_AUTHORITY_INVALID
#        TypeError: Failed to fetch
#
#  원인: 서버가 자체 서명(self-signed) 인증서를 사용하므로 브라우저가 신뢰하지 않음.
#        신뢰할 수 없는 출처에서는 CSS 뿐 아니라 같은 출처의 fetch(API) 호출까지 차단됨.
#
#  사용법 (관리자 권한 PowerShell):
#        cd E:\dev\gemini
#        powershell -ExecutionPolicy Bypass -File .\install-cert.ps1
#
#  되돌리기 (인증서 제거):
#        Get-ChildItem Cert:\LocalMachine\Root | Where-Object { $_.Subject -like '*CN=localhost*' } | Remove-Item
# =============================================================================

$ErrorActionPreference = 'Stop'

$certPath = Join-Path $PSScriptRoot 'certificate.pem'

if (-not (Test-Path $certPath)) {
    Write-Host "[오류] certificate.pem 파일을 찾을 수 없습니다: $certPath" -ForegroundColor Red
    Write-Host "       서버 폴더(E:\dev\gemini)에서 실행해 주세요." -ForegroundColor Yellow
    exit 1
}

# 관리자 권한 확인
$isAdmin = ([Security.Principal.WindowsPrincipal] `
    [Security.Principal.WindowsIdentity]::GetCurrent()
).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if (-not $isAdmin) {
    Write-Host "[오류] 관리자 권한이 필요합니다." -ForegroundColor Red
    Write-Host "       PowerShell 을 '관리자 권한으로 실행' 후 다시 시도해 주세요." -ForegroundColor Yellow
    exit 1
}

Write-Host "인증서 정보 확인 중..." -ForegroundColor Cyan
$cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($certPath)
Write-Host ("  Subject : {0}" -f $cert.Subject)
Write-Host ("  Expires : {0:yyyy-MM-dd}" -f $cert.NotAfter)

# 이미 등록되어 있는지 확인
$existing = Get-ChildItem Cert:\LocalMachine\Root |
    Where-Object { $_.Thumbprint -eq $cert.Thumbprint }

if ($existing) {
    Write-Host "`n이미 신뢰된 루트 인증서로 등록되어 있습니다." -ForegroundColor Green
} else {
    Write-Host "`n신뢰된 루트 인증 기관 저장소에 등록합니다..." -ForegroundColor Cyan
    Import-Certificate -FilePath $certPath -CertStoreLocation Cert:\LocalMachine\Root | Out-Null
    Write-Host "등록 완료." -ForegroundColor Green
}

Write-Host @"

---------------------------------------------------------------------
 다음 단계
 1) 브라우저를 완전히 종료했다가 다시 실행합니다.
    (탭만 닫는 것으로는 부족합니다. 모든 창을 닫아 주세요.)
 2) https://localhost:3443/login 으로 접속해 경고가 사라졌는지 확인합니다.
 3) 인사평가 > 기간 · 항목 관리 에서 항목 추가 / 역할 지정을 다시 시도합니다.

 인증서 신뢰 등록이 어렵다면 HTTP 로 접속할 수도 있습니다.
    set HTTP_PORT=3080 && npm start
  → http://localhost:3080
---------------------------------------------------------------------
"@ -ForegroundColor Cyan
