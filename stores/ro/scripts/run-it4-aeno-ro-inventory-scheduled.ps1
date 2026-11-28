param(
  [ValidateSet("Inventory","Scheduled","Preview","Pilot","Prices","Rollback")][string]$Mode="Scheduled",
  [string]$Sku,[string]$Snapshot,[string]$OutDir,[string]$ExpectCurrent,[string]$ExpectTarget
)
$ErrorActionPreference = "Stop"

$root = Split-Path $PSScriptRoot -Parent
$secretsPath = Join-Path $root ".local-secrets\aeno-ro-it4.clixml"
$logPath = Join-Path $root "data\it4\ro-sync\scheduled-run.log"
$syncScript = Join-Path $PSScriptRoot "it4-aeno-ro-inventory-sync.ps1"
$nodeExe = Join-Path $env:ProgramFiles "nodejs\node.exe"

function ConvertTo-PlainText([securestring]$Value) {
  $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Value)
  try {
    return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
  }
}

$startedAt = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
$runId = [Guid]::NewGuid().ToString("N")
$locationPushed = $false
$mutexHeld = $false
$mutex = [Threading.Mutex]::new($false, "Local\AENO_RO_IT4_SYNC_FZNMJN_E0")
try {
  $null = New-Item -ItemType Directory -Path (Split-Path $logPath -Parent) -Force
  $mutexHeld = $mutex.WaitOne(0)
  if (-not $mutexHeld) {
    Add-Content -LiteralPath $logPath -Value "[$startedAt] skipped concurrent run=$runId"
    exit 3
  }
  Add-Content -LiteralPath $logPath -Value "[$startedAt] started run=$runId identity=$([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)"

  if (-not (Test-Path -LiteralPath $secretsPath)) {
    throw "Missing encrypted configuration: $secretsPath"
  }
  if (-not (Test-Path -LiteralPath $nodeExe)) {
    throw "Node.js executable not found: $nodeExe"
  }

  $config = Import-Clixml -LiteralPath $secretsPath
  $env:SHOPIFY_CLIENT_ID = $config.ClientId
  $env:SHOPIFY_CLIENT_SECRET = ConvertTo-PlainText $config.ClientSecret
  $env:IT4_RO_STOCK_FEED_URL = ConvertTo-PlainText $config.FeedUrl

  Push-Location -LiteralPath $root
  $locationPushed = $true
  $inventoryCode=0
  if($Mode -in "Inventory","Scheduled") {
    try {
      $out=& $syncScript -NodeExe $nodeExe -Execute 2>&1
      $inventoryCode=$LASTEXITCODE
      Add-Content -LiteralPath $logPath -Value "[$startedAt] stock=$inventoryCode run=$runId`r`n$($out -join "`r`n")"
    } catch { $inventoryCode=1; Add-Content -LiteralPath $logPath -Value "[$startedAt] stock failed run=$runId" }
  }
  $priceCode=0
  if($Mode -ne "Inventory") {
    . (Join-Path $PSScriptRoot 'it4-aeno-ro-retail-input.ps1')
    $payload=if($Mode -ne 'Rollback'){Get-AenoRoRetailInput}else{''}
    $params=@((Join-Path $PSScriptRoot 'it4-aeno-ro-inventory-sync.mjs'),'--retail-mode',$Mode)
    if($Mode -ne 'Preview'){$params+=@('--confirm','AENO_RO_XML_RETAIL')}
    if($Sku){$params+=@('--sku',$Sku)}
    if($Snapshot){$params+=@('--snapshot',$Snapshot)}
    if($OutDir){$params+=@('--out-dir',$OutDir)}
    if($ExpectCurrent){$params+=@('--expect-current',$ExpectCurrent)}
    if($ExpectTarget){$params+=@('--expect-target',$ExpectTarget)}
    $OutputEncoding=[Text.UTF8Encoding]::new($false)
    $ErrorActionPreference='Continue'
    $out=$payload | & $nodeExe @params 2>&1
    $priceCode=$LASTEXITCODE
    $ErrorActionPreference='Stop'
    Add-Content -LiteralPath $logPath -Value "[$startedAt] retail=$priceCode mode=$Mode run=$runId`r`n$($out -join "`r`n")"
    Write-Output $out
  }
  $exitCode=[Math]::Max([int]$inventoryCode,[int]$priceCode)
  Add-Content -LiteralPath $logPath -Value "[$startedAt] exit=$exitCode run=$runId"
  exit $exitCode
} catch {
  Add-Content -LiteralPath $logPath -Value "[$startedAt] ERROR mode=$Mode run=$runId (details suppressed)"
  throw "RO launcher failed; no authenticated request details logged."
} finally {
  if ($locationPushed) {
    Pop-Location
  }
  Remove-Item Env:SHOPIFY_CLIENT_ID -ErrorAction SilentlyContinue
  Remove-Item Env:SHOPIFY_CLIENT_SECRET -ErrorAction SilentlyContinue
  Remove-Item Env:IT4_RO_STOCK_FEED_URL -ErrorAction SilentlyContinue
  if ($mutexHeld) {
    try { $mutex.ReleaseMutex() } catch {}
  }
  $mutex.Dispose()
}
