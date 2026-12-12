# SAPI5 koprusunu Chrome'a tanitir (yalnizca gecerli kullanici icin, yonetici izni gerekmez).
#   Kurmak   :  kur.bat          (ya da:  powershell -ExecutionPolicy Bypass -File kur.ps1)
#   Kaldirmak:  powershell -ExecutionPolicy Bypass -File kur.ps1 -Kaldir
# Not: Windows PowerShell 5.1 BOM'suz dosyalari ANSI okudugu icin bu dosyada Turkce harf kullanilmadi.
param([switch]$Kaldir)

$ErrorActionPreference = 'Stop'
$hostName = 'com.ytdub.sapi5'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$exe = Join-Path $here 'sapi5host.exe'
$manifest = Join-Path $here "$hostName.json"
# Chrome ve Microsoft Edge icin ayri kayit (eklenti Edge'e de yuklenebilir).
$regKeys = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$hostName",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$hostName"
)

if ($Kaldir) {
    foreach ($regKey in $regKeys) { if (Test-Path $regKey) { Remove-Item $regKey -Force } }
    Write-Host 'SAPI5 koprusu kaldirildi.'
    return
}

if (-not (Test-Path $exe)) {
    $framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
    if (-not (Test-Path (Join-Path $framework 'csc.exe'))) { $framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319' }
    $csc = Join-Path $framework 'csc.exe'
    if (-not (Test-Path $csc)) { throw '.NET Framework 4 derleyicisi (csc.exe) bulunamadi.' }
    # System.Speech.dll, framework klasorunun WPF alt klasorunde durur.
    & $csc /nologo /optimize+ /target:exe "/out:$exe" "/lib:$(Join-Path $framework 'WPF')" /r:System.Speech.dll /r:System.Web.Extensions.dll (Join-Path $here 'sapi5host.cs')
    if ($LASTEXITCODE -ne 0) { throw 'sapi5host.exe derlenemedi.' }
}

foreach ($regKey in $regKeys) {
    New-Item -Path $regKey -Force | Out-Null
    Set-ItemProperty -Path $regKey -Name '(default)' -Value $manifest
}
Write-Host "SAPI5 koprusu kuruldu (Chrome ve Edge): $manifest"
Write-Host 'Tarayicida eklentiyi yeniden yukleyin; ses listesinde "Windows SAPI5" grubu gorunecek.'
