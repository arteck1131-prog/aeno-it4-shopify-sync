param(
  [string]$Feed = $env:IT4_RO_STOCK_FEED_URL,
  [string]$Shop = "fznmjn-e0.myshopify.com",
  [string]$LocationId = "gid://shopify/Location/122475872598",
  [string]$NodeExe = $env:NODE_EXE,
  [switch]$Execute
)

$ErrorActionPreference = "Stop"
$runner = Join-Path $PSScriptRoot "it4-aeno-ro-inventory-sync.mjs"
$arguments = @(
  $runner,
  "--feed", $Feed,
  "--shop", $Shop,
  "--location-id", $LocationId,
  "--expected-currency", "RON"
)

if ([string]::IsNullOrWhiteSpace($Feed)) {
  throw "Set IT4_RO_STOCK_FEED_URL or pass -Feed."
}

if ([string]::IsNullOrWhiteSpace($NodeExe)) {
  $installedNode = Join-Path $env:ProgramFiles "nodejs\node.exe"
  if (Test-Path -LiteralPath $installedNode) {
    $NodeExe = $installedNode
  } else {
    $NodeExe = (Get-Command node.exe -ErrorAction Stop).Source
  }
}

if ($Execute) {
  $arguments += @("--execute", "true", "--confirm", "AENO_RO_INVENTORY_ONLY")
}

& $NodeExe @arguments
if ($LASTEXITCODE -ne 0) {
  throw "AENO RO IT4 sync failed with exit code $LASTEXITCODE."
}
