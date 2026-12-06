param(
  [string]$DataDirectory = 'D:\software\ClaudeCodeUI',
  [string]$Address = '10.10.24.218',
  [int]$Port = 3443
)
$ErrorActionPreference = 'Stop'
$tlsDirectory = Join-Path $DataDirectory 'tls'
New-Item -ItemType Directory -Path $tlsDirectory -Force | Out-Null
$rootPath = Join-Path $tlsDirectory 'cloudcli-local-ca.cer'
$leafPath = Join-Path $tlsDirectory 'server.pem'
$keyPath = Join-Path $tlsDirectory 'server-key.pem'
if (!(Test-Path -LiteralPath $rootPath) -or !(Test-Path -LiteralPath $leafPath) -or !(Test-Path -LiteralPath $keyPath)) {
  $rootKey = [System.Security.Cryptography.RSA]::Create(3072)
  $rootRequest = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=CloudCLI Local CA', $rootKey, [System.Security.Cryptography.HashAlgorithmName]::SHA256, [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
  $rootRequest.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true, $false, 0, $true))
  $rootRequest.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new([System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyCertSign -bor [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::CrlSign, $true))
  $root = $rootRequest.CreateSelfSigned([DateTimeOffset]::Now.AddDays(-1), [DateTimeOffset]::Now.AddYears(5))
  $leafKey = [System.Security.Cryptography.RSA]::Create(2048)
  $leafRequest = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=CloudCLI Local', $leafKey, [System.Security.Cryptography.HashAlgorithmName]::SHA256, [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
  $san = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
  $san.AddIpAddress([System.Net.IPAddress]::Parse($Address))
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
  if (!(Get-NetFirewallRule -DisplayName "CloudCLI HTTPS LAN TCP $Port" -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName "CloudCLI HTTPS LAN TCP $Port" -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port -RemoteAddress LocalSubnet | Out-Null
  }
}
$configPath = Join-Path $DataDirectory 'https-config.json'
@{ target = 'http://127.0.0.1:3001'; port = $Port; key = $keyPath; cert = $leafPath } | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding utf8
$repoRoot = Split-Path -Parent $PSScriptRoot
Copy-Item -LiteralPath $rootPath -Destination (Join-Path $repoRoot 'dist\cloudcli-local-ca.cer') -Force
if (!(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) {
  Start-Process -FilePath 'D:\software\nodejs\node.exe' -ArgumentList (Join-Path $PSScriptRoot 'https-proxy.mjs'), $configPath -WorkingDirectory $DataDirectory -WindowStyle Hidden -RedirectStandardOutput (Join-Path $DataDirectory 'logs\https.out.log') -RedirectStandardError (Join-Path $DataDirectory 'logs\https.err.log') | Out-Null
}
Write-Output "HTTPS endpoint: https://${Address}:$Port"
Write-Output "Trust the local CA on each client: http://${Address}:3001/cloudcli-local-ca.cer"
