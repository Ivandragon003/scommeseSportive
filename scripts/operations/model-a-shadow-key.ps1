#Requires -Version 7.6
<#
.SYNOPSIS
Creates or uses a local recipient for the Model A shadow artifact.
.DESCRIPTION
Init returns the public PEM path and certificate fingerprint. A key name can
identify a separate recipient during a rotation. Archive the encrypted
recipient.pfx.dpapi file outside Git. Restore it to the same named directory
using the Windows account and DPAPI profile that protected it, then run Init
to regenerate the public certificate. Retain the old recipient files for
older artifacts.
.EXAMPLE
./scripts/operations/model-a-shadow-key.ps1 -Action Init
.EXAMPLE
./scripts/operations/model-a-shadow-key.ps1 -Action Decrypt -ArtifactPath ./shadow.cms -OutputPath ./shadow.tar.gz
#>
[CmdletBinding(DefaultParameterSetName = 'Init')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Init')]
    [Parameter(Mandatory, ParameterSetName = 'Decrypt')]
    [ValidateSet('Init', 'Decrypt')]
    [string] $Action,

    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$')]
    [string] $KeyName = 'current',

    [Parameter(Mandatory, ParameterSetName = 'Decrypt')]
    [string] $ArtifactPath,

    [Parameter(Mandatory, ParameterSetName = 'Decrypt')]
    [string] $OutputPath,

    [Parameter(ParameterSetName = 'Decrypt')]
    [string] $OpenSslPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (!$IsWindows) {
    throw 'Windows is required for the CurrentUser DPAPI recipient.'
}
if (($Action -eq 'Decrypt') -ne ($PSCmdlet.ParameterSetName -eq 'Decrypt')) {
    throw 'Decrypt requires ArtifactPath and OutputPath. Init accepts only KeyName.'
}

$localData = [Environment]::GetFolderPath('LocalApplicationData')
if ([string]::IsNullOrWhiteSpace($localData)) {
    throw 'Windows LocalAppData is unavailable.'
}
$recipientDirectory = Join-Path $localData "FootPredictor/ModelAShadow/recipient-$KeyName"
$pfxPath = Join-Path $recipientDirectory 'recipient.pfx.dpapi'
$publicPem = Join-Path $recipientDirectory 'recipient-public.pem'
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
$entropy = [Text.Encoding]::UTF8.GetBytes('FootPredictor Model A shadow recipient v1')

function New-Recipient {
    [IO.Directory]::CreateDirectory($recipientDirectory) | Out-Null
    $pending = Join-Path $recipientDirectory ([IO.Path]::GetRandomFileName())
    $rsa = [Security.Cryptography.RSA]::Create(3072)
    try {
        $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
            'CN=FootPredictor Model A Shadow',
            $rsa,
            [Security.Cryptography.HashAlgorithmName]::SHA256,
            [Security.Cryptography.RSASignaturePadding]::Pkcs1
        )
        $usage = [Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new(
            [Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyEncipherment, $true
        )
        $request.CertificateExtensions.Add($usage)
        $now = [DateTimeOffset]::UtcNow
        $certificate = $request.CreateSelfSigned($now.AddMinutes(-5), $now.AddYears(5))
        try {
            $pfx = $certificate.Export([Security.Cryptography.X509Certificates.X509ContentType]::Pkcs12, '')
            try {
                $protected = [Security.Cryptography.ProtectedData]::Protect($pfx, $entropy, $scope)
            } finally {
                [Array]::Clear($pfx)
            }
        } finally {
            $certificate.Dispose()
        }
        [IO.File]::WriteAllBytes($pending, $protected)
        try {
            [IO.File]::Move($pending, $pfxPath)
        } catch [IO.IOException] {
            if (![IO.File]::Exists($pfxPath)) { throw }
        }
    } finally {
        $rsa.Dispose()
        [IO.File]::Delete($pending)
    }
}

function Read-Recipient {
    $protected = [IO.File]::ReadAllBytes($pfxPath)
    try {
        $pfx = [Security.Cryptography.ProtectedData]::Unprotect($protected, $entropy, $scope)
    } catch [Security.Cryptography.CryptographicException] {
        throw 'Unable to unlock the DPAPI recipient. Use the original Windows account and DPAPI profile.'
    }
    try {
        $keyFlags = [Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet -bor
            [Security.Cryptography.X509Certificates.X509KeyStorageFlags]::Exportable
        return [Security.Cryptography.X509Certificates.X509Certificate2]::new(
            $pfx, '', $keyFlags
        )
    } finally {
        [Array]::Clear($pfx)
    }
}

function Publish-PublicPem($certificate) {
    $pem = $certificate.ExportCertificatePem() + "`n"
    if (![IO.File]::Exists($publicPem)) {
        $pending = Join-Path $recipientDirectory ([IO.Path]::GetRandomFileName())
        try {
            [IO.File]::WriteAllText($pending, $pem, [Text.Encoding]::ASCII)
            try {
                [IO.File]::Move($pending, $publicPem)
            } catch [IO.IOException] {
                if (![IO.File]::Exists($publicPem)) { throw }
            }
        } finally {
            [IO.File]::Delete($pending)
        }
    }
    if (![string]::Equals([IO.File]::ReadAllText($publicPem), $pem, [StringComparison]::Ordinal)) {
        throw 'The stored public PEM differs from this DPAPI recipient.'
    }
}

function Resolve-OpenSsl {
    if ($OpenSslPath) {
        return (Get-Item -LiteralPath $OpenSslPath).FullName
    }
    $command = Get-Command openssl.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($command) { return $command.Source }
    $git = Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($git) {
        $candidate = Join-Path (Split-Path (Split-Path $git.Source)) 'usr/bin/openssl.exe'
        if ([IO.File]::Exists($candidate)) { return $candidate }
    }
    throw 'OpenSSL was unavailable. Provide the path to an OpenSSL 3 executable with -OpenSslPath.'
}

function Invoke-CmsDecrypt($certificate, [string] $source, [string] $destination) {
    # OpenSSL file loaders need a seekable key input on Windows. The transient
    # file contains encrypted PKCS#8 and its single-use password travels on stdin.
    $encryptedKey = Join-Path $recipientDirectory ([IO.Path]::GetRandomFileName())
    $startInfo = [Diagnostics.ProcessStartInfo]::new((Resolve-OpenSsl))
    $startInfo.UseShellExecute = $false
    $startInfo.RedirectStandardInput = $true
    $startInfo.RedirectStandardError = $true
    $startInfo.CreateNoWindow = $true
    foreach ($arg in @('cms', '-decrypt', '-binary', '-inform', 'DER', '-in', $source,
            '-recip', $publicPem, '-inkey', $encryptedKey, '-passin', 'stdin', '-out', $destination)) {
        $startInfo.ArgumentList.Add($arg)
    }

    $rsa = [Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($certificate)
    try {
        $random = [Security.Cryptography.RandomNumberGenerator]::GetBytes(32)
        try {
            $password = [Convert]::ToBase64String($random)
        } finally {
            [Array]::Clear($random)
        }
        $pbe = [Security.Cryptography.PbeParameters]::new(
            [Security.Cryptography.PbeEncryptionAlgorithm]::Aes256Cbc,
            [Security.Cryptography.HashAlgorithmName]::SHA256, 210000
        )
        $encryptedDer = $rsa.ExportEncryptedPkcs8PrivateKey($password, $pbe)
        $pem = [Security.Cryptography.PemEncoding]::WriteString('ENCRYPTED PRIVATE KEY', $encryptedDer)
        [IO.File]::WriteAllText($encryptedKey, $pem, [Text.Encoding]::ASCII)
        $openssl = [Diagnostics.Process]::Start($startInfo)
        try {
            $drain = $openssl.StandardError.ReadToEndAsync()
            try {
                $passwordLine = [Text.Encoding]::ASCII.GetBytes($password + "`n")
                try {
                    $openssl.StandardInput.BaseStream.Write($passwordLine, 0, $passwordLine.Length)
                } finally {
                    [Array]::Clear($passwordLine)
                }
            } finally {
                $openssl.StandardInput.Close()
            }
            $openssl.WaitForExit()
            [void] $drain.GetAwaiter().GetResult()
            if ($openssl.ExitCode -ne 0) {
                throw "CMS decryption failed (OpenSSL exit $($openssl.ExitCode))."
            }
        } finally {
            $openssl.Dispose()
        }
    } finally {
        $rsa.Dispose()
        [IO.File]::Delete($encryptedKey)
    }
}

if (![IO.File]::Exists($pfxPath)) {
    if ($Action -eq 'Decrypt') {
        throw "The DPAPI recipient '$KeyName' has not been initialized."
    }
    if ([IO.File]::Exists($publicPem)) {
        if (![IO.File]::Exists($pfxPath)) {
            throw 'The public PEM is present but its DPAPI recipient is missing. Restore the protected backup.'
        }
    } else {
        New-Recipient
    }
}
$certificate = Read-Recipient
try {
    Publish-PublicPem $certificate
    $fingerprint = $certificate.GetCertHashString([Security.Cryptography.HashAlgorithmName]::SHA256)
    if ($Action -eq 'Init') {
        [pscustomobject] @{
            PublicPem = $publicPem
            CertificateSha256 = $fingerprint
            ProtectedBackup = $pfxPath
            ExpiresUtc = $certificate.NotAfter.ToUniversalTime().ToString('o')
        }
        return
    }

    $source = (Get-Item -LiteralPath $ArtifactPath).FullName
    $destination = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputPath)
    if ($destination.Equals($source, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Use an output path distinct from the CMS artifact.'
    }
    $pending = Join-Path ([IO.Path]::GetDirectoryName($destination)) ([IO.Path]::GetRandomFileName())
    try {
        Invoke-CmsDecrypt $certificate $source $pending
        try {
            [IO.File]::Move($pending, $destination)
        } catch [IO.IOException] {
            if (![IO.File]::Exists($destination)) { throw }
            if ((Get-FileHash -LiteralPath $pending).Hash -ne (Get-FileHash -LiteralPath $destination).Hash) {
                throw 'The output path already contains different data.'
            }
        }
        [pscustomobject] @{ OutputPath = $destination; CertificateSha256 = $fingerprint }
    } finally {
        [IO.File]::Delete($pending)
    }
} finally {
    $certificate.Dispose()
}
