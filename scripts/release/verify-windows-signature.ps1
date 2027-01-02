[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string[]]$Paths,

    [switch]$RequireValid,
    [switch]$RequireTimestamp,
    [string]$ExpectedPublisher = '',
    [string]$ExpectedIssuer = '',
    [switch]$AllowUnsignedDev,
    [switch]$Json,
    [string]$WriteStatusFile = ''
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($RequireValid -and $AllowUnsignedDev) {
    Write-Error 'Cannot combine -RequireValid with -AllowUnsignedDev.'
    exit 1
}

$expandedPaths = @($Paths | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
$results = @()
$failures = @()

foreach ($rawPath in $expandedPaths) {
    if (-not (Test-Path -LiteralPath $rawPath -PathType Leaf)) {
        $failures += "Missing executable: $rawPath"
        continue
    }

    $resolvedPath = (Resolve-Path -LiteralPath $rawPath).Path
    $fileItem = Get-Item -LiteralPath $resolvedPath
    if ($fileItem.Length -le 0) {
        $failures += "Executable is empty (0 bytes): $resolvedPath"
        continue
    }

    $sig = Get-AuthenticodeSignature -LiteralPath $resolvedPath
    $vi = $fileItem.VersionInfo
    $sha256 = (Get-FileHash -LiteralPath $resolvedPath -Algorithm SHA256).Hash.ToLowerInvariant()

    $signerSubject = ''
    $signerIssuer = ''
    $signerThumbprint = ''
    $signerNotAfter = ''
    $isSelfSigned = $false
    $chainValid = $false
    $chainErrors = @()

    if ($null -ne $sig.SignerCertificate) {
        $signerSubject = [string]$sig.SignerCertificate.Subject
        $signerIssuer = [string]$sig.SignerCertificate.Issuer
        $signerThumbprint = [string]$sig.SignerCertificate.Thumbprint
        $signerNotAfter = $sig.SignerCertificate.NotAfter.ToUniversalTime().ToString('o')
        $isSelfSigned = ($signerSubject -ne '' -and $signerSubject -eq $signerIssuer)

        $chain = New-Object System.Security.Cryptography.X509Certificates.X509Chain
        $chain.ChainPolicy.RevocationMode = [System.Security.Cryptography.X509Certificates.X509RevocationMode]::Online
        $chain.ChainPolicy.RevocationFlag = [System.Security.Cryptography.X509Certificates.X509RevocationFlag]::ExcludeRoot
        $chainValid = $chain.Build($sig.SignerCertificate)
        foreach ($st in $chain.ChainStatus) {
            if ($st.Status -ne [System.Security.Cryptography.X509Certificates.X509ChainStatusFlags]::NoError) {
                $chainErrors += "$($st.Status): $($st.StatusInformation.Trim())"
            }
        }
    }

    $hasTimestamp = ($null -ne $sig.TimeStamperCertificate)
    $timestampSubject = if ($hasTimestamp) { [string]$sig.TimeStamperCertificate.Subject } else { '' }
    $timestampNotAfter = if ($hasTimestamp) { $sig.TimeStamperCertificate.NotAfter.ToUniversalTime().ToString('o') } else { '' }

    $statusStr = [string]$sig.Status
    $isUnsigned = ($statusStr -eq 'NotSigned')
    $signingLabel = if ($statusStr -eq 'Valid' -and $chainValid -and -not $isSelfSigned -and $hasTimestamp) {
        'AUTHENTICODE SIGNED (VALID + TIMESTAMPED)'
    } elseif ($statusStr -eq 'Valid' -and $chainValid -and -not $isSelfSigned) {
        'AUTHENTICODE SIGNED (VALID, NO TIMESTAMP)'
    } elseif ($isSelfSigned) {
        'SELF-SIGNED CERTIFICATE - NOT ACCEPTABLE FOR PUBLIC TRUST'
    } elseif ($isUnsigned) {
        'UNSIGNED - DO NOT PRESENT AS AUTHENTICODE SIGNED'
    } else {
        "INVALID SIGNATURE STATUS: $statusStr"
    }

    $entry = [ordered]@{
        fileName                 = $fileItem.Name
        path                     = $resolvedPath
        sizeBytes                = $fileItem.Length
        sha256                   = $sha256
        signatureStatus          = $statusStr
        signingLabel             = $signingLabel
        unsignedDevelopmentBuild = $isUnsigned
        signerSubject            = $signerSubject
        signerIssuer             = $signerIssuer
        isSelfSigned             = $isSelfSigned
        signerThumbprint         = $signerThumbprint
        signerNotAfterUtc        = $signerNotAfter
        chainValid               = $chainValid
        chainErrors              = $chainErrors
        hasTimestamp             = $hasTimestamp
        timestampSubject         = $timestampSubject
        timestampNotAfterUtc     = $timestampNotAfter
        companyName              = [string]$vi.CompanyName
        productName              = [string]$vi.ProductName
        fileDescription          = [string]$vi.FileDescription
        legalCopyright           = [string]$vi.LegalCopyright
        fileVersion              = [string]$vi.FileVersion
        productVersion           = [string]$vi.ProductVersion
        originalFilename         = [string]$vi.OriginalFilename
    }
    $results += [pscustomobject]$entry

    # Always reject corrupt / tampered signatures
    if ($statusStr -eq 'HashMismatch' -or $statusStr -eq 'Incompatible' -or $statusStr -eq 'NotSupportedFileFormat') {
        $failures += "$($fileItem.Name): unacceptable signature status '$statusStr'"
    }

    if ($RequireValid) {
        if ($statusStr -ne 'Valid') {
            $failures += "$($fileItem.Name): expected Authenticode status 'Valid', got '$statusStr'"
        }
        if (-not $chainValid) {
            $failures += "$($fileItem.Name): certificate chain validation failed ($($chainErrors -join '; '))"
        }
        if ($isSelfSigned) {
            $failures += "$($fileItem.Name): self-signed certificate is not acceptable for public trust ($signerSubject)"
        }
    }

    if ($RequireTimestamp -and -not $hasTimestamp) {
        $failures += "$($fileItem.Name): missing RFC 3161 timestamp counter-signature"
    }

    if (-not [string]::IsNullOrWhiteSpace($ExpectedPublisher)) {
        if ($isUnsigned -or -not $signerSubject.Contains($ExpectedPublisher)) {
            $failures += "$($fileItem.Name): signer subject '$signerSubject' does not contain expected publisher '$ExpectedPublisher'"
        }
    }

    if (-not [string]::IsNullOrWhiteSpace($ExpectedIssuer)) {
        if ($isUnsigned -or -not $signerIssuer.Contains($ExpectedIssuer)) {
            $failures += "$($fileItem.Name): signer issuer '$signerIssuer' does not contain expected issuer '$ExpectedIssuer'"
        }
    }

    if ($AllowUnsignedDev) {
        if (-not $isUnsigned -and $statusStr -ne 'Valid') {
            $failures += "$($fileItem.Name): unexpected non-valid signature status '$statusStr'"
        }
        if ([string]$vi.CompanyName -ne 'AllGood') {
            $failures += "$($fileItem.Name): PE CompanyName expected 'AllGood', got '$($vi.CompanyName)'"
        }
        if ([string]$vi.ProductName -ne 'AllGood') {
            $failures += "$($fileItem.Name): PE ProductName expected 'AllGood', got '$($vi.ProductName)'"
        }
    } elseif (-not $RequireValid -and $isUnsigned) {
        $failures += "$($fileItem.Name): binary is unsigned (pass -AllowUnsignedDev for local/unsigned builds)"
    }
}

if (-not [string]::IsNullOrWhiteSpace($WriteStatusFile)) {
    $parentDir = Split-Path -Parent $WriteStatusFile
    if (-not [string]::IsNullOrWhiteSpace($parentDir) -and -not (Test-Path -LiteralPath $parentDir)) {
        New-Item -ItemType Directory -Force -Path $parentDir | Out-Null
    }
    $statusPayload = [ordered]@{
        generatedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
        requireValid   = [bool]$RequireValid
        allowUnsigned  = [bool]$AllowUnsignedDev
        allValid       = ($failures.Count -eq 0 -and @($results | Where-Object { $_.signatureStatus -ne 'Valid' -or $_.isSelfSigned }).Count -eq 0)
        artifacts      = $results
    }
    $statusPayload | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $WriteStatusFile -Encoding UTF8
}

if ($Json) {
    $results | ConvertTo-Json -Depth 6
} else {
    foreach ($item in $results) {
        Write-Output "=== $($item.fileName) ==="
        Write-Output "  SigningLabel : $($item.signingLabel)"
        Write-Output "  Status       : $($item.signatureStatus)"
        Write-Output "  ChainValid   : $($item.chainValid)"
        Write-Output "  SelfSigned   : $($item.isSelfSigned)"
        Write-Output "  Timestamp    : $($item.hasTimestamp) ($($item.timestampSubject))"
        Write-Output "  Publisher    : $($item.signerSubject)"
        Write-Output "  Issuer       : $($item.signerIssuer)"
        Write-Output "  Thumbprint   : $($item.signerThumbprint)"
        Write-Output "  CompanyName  : $($item.companyName)"
        Write-Output "  ProductName  : $($item.productName)"
        Write-Output "  FileVersion  : $($item.fileVersion)"
        Write-Output "  ProductVer   : $($item.productVersion)"
        Write-Output "  SHA256       : $($item.sha256)"
        Write-Output "  SizeBytes    : $($item.sizeBytes)"
    }
}

if ($failures.Count -gt 0) {
    foreach ($err in $failures) {
        Write-Error "[verify-windows-signature] $err"
    }
    exit 1
}

exit 0
