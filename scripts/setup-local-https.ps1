param(
  [string]$DataDirectory = (Join-Path $HOME '.friday'),
  [string]$Address = '127.0.0.1',
  [int]$Port = 3443,
  [string]$TargetUrl = 'http://127.0.0.1:3001',
  [string]$ListenHost = '127.0.0.1',
  [string]$NodePath = ''
)
$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($NodePath)) {
  $nodeCmd = Get-Command node -ErrorAction Stop
  $NodePath = $nodeCmd.Source
}

$tlsDirectory = Join-Path $DataDirectory 'tls'
$logsDirectory = Join-Path $DataDirectory 'logs'
New-Item -ItemType Directory -Path $tlsDirectory -Force | Out-Null
New-Item -ItemType Directory -Path $logsDirectory -Force | Out-Null

$rootPath = Join-Path $tlsDirectory 'friday-local-ca.cer'
$leafPath = Join-Path $tlsDirectory 'server.pem'
$keyPath = Join-Path $tlsDirectory 'server-key.pem'

if (!(Test-Path -LiteralPath $rootPath) -or !(Test-Path -LiteralPath $leafPath) -or !(Test-Path -LiteralPath $keyPath)) {
  $rootKey = [System.Security.Cryptography.RSA]::Create(3072)
  $rootRequest = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=FRIDAY Local CA', $rootKey, [System.Security.Cryptography.HashAlgorithmName]::SHA256, [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
  $rootRequest.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true, $false, 0, $true))
  $rootRequest.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new([System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyCertSign -bor [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::CrlSign, $true))
  $root = $rootRequest.CreateSelfSigned([DateTimeOffset]::Now.AddDays(-1), [DateTimeOffset]::Now.AddYears(5))
  $leafKey = [System.Security.Cryptography.RSA]::Create(2048)
  $leafRequest = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=FRIDAY Local', $leafKey, [System.Security.Cryptography.HashAlgorithmName]::SHA256, [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
  $san = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
  $parsedIp = $null
  if ([System.Net.IPAddress]::TryParse($Address, [ref]$parsedIp)) {
    $san.AddIpAddress($parsedIp)
  } else {
    $san.AddDnsName($Address)
  }
  $san.AddIpAddress([System.Net.IPAddress]::Loopback)
  $san.AddDnsName('localhost')
  $leafRequest.CertificateExtensions.Add($san.Build())
  $leafRequest.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false, $false, 0, $true))
  $usage = [System.Security.Cryptography.OidCollection]::new()
  $usage.Add([System.Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.1')) | Out-Null
  $leafRequest.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($usage, $false))
  $serial = [System.Security.Cryptography.RandomNumberGenerator]::GetBytes(16)
  $leaf = $leafRequest.Create($root, [DateTimeOffset]::Now.AddDays(-1), [DateTimeOffset]::Now.AddYears(1), $serial)
  [System.IO.File]::WriteAllBytes($rootPath, $root.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert))
  [System.IO.File]::WriteAllText($leafPath, $leaf.ExportCertificatePem() + "`n" + $root.ExportCertificatePem())
  [System.IO.File]::WriteAllText($keyPath, $leafKey.ExportPkcs8PrivateKeyPem())
  $rootKey.Dispose()
  $leafKey.Dispose()
}

# Local-machine import is silent when setup is run as administrator; clients still trust their own copy.
if (([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Import-Certificate -FilePath $rootPath -CertStoreLocation Cert:\LocalMachine\Root | Out-Null
  if (!(Get-NetFirewallRule -DisplayName "FRIDAY HTTPS LAN TCP $Port" -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName "FRIDAY HTTPS LAN TCP $Port" -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port -RemoteAddress LocalSubnet | Out-Null
  }
}

$configPath = Join-Path $DataDirectory 'https-config.json'
@{ target = $TargetUrl; host = $ListenHost; port = $Port; key = $keyPath; cert = $leafPath } | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding utf8
$repoRoot = Split-Path -Parent $PSScriptRoot
$distDir = Join-Path $repoRoot 'dist'
if (Test-Path -LiteralPath $distDir) {
  Copy-Item -LiteralPath $rootPath -Destination (Join-Path $distDir 'friday-local-ca.cer') -Force
}

if (!(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) {
  Start-Process -FilePath $NodePath -ArgumentList (Join-Path $PSScriptRoot 'https-proxy.mjs'), $configPath -WorkingDirectory $DataDirectory -WindowStyle Hidden -RedirectStandardOutput (Join-Path $logsDirectory 'https.out.log') -RedirectStandardError (Join-Path $logsDirectory 'https.err.log') | Out-Null
}
Write-Output "HTTPS endpoint: https://${Address}:$Port"
Write-Output "Local CA certificate: $rootPath"
