# Return only public retail data. The authenticated URL never leaves this process.
function Get-AenoRoRetailInput {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  $client=$null; $response=$null; $reader=$null
  try {
    Add-Type -AssemblyName System.Net.Http
    $file=Join-Path $env:LOCALAPPDATA 'AENO\RO-IT4\retail-705.xmlurl.clixml'
    $secure=Import-Clixml -LiteralPath $file
    if($secure -isnot [Security.SecureString]) { throw 'wrong-config' }
    $uri=[uri]([Net.NetworkCredential]::new('', $secure).Password)
    if ($uri.Scheme -ne 'https' -or $uri.Host -ne 'services.it4profit.com' -or !$uri.IsDefaultPort -or
        $uri.UserInfo -or $uri.Fragment -or $uri.AbsolutePath -cne '/product/en/705/PriceAvail.xml') { throw 'wrong-source' }
    $handler=New-Object Net.Http.HttpClientHandler
    $handler.AllowAutoRedirect=$false
    $client=New-Object Net.Http.HttpClient($handler)
    $client.Timeout=[TimeSpan]::FromSeconds(60)
    $response=$client.GetAsync($uri).GetAwaiter().GetResult()
    if (!$response.IsSuccessStatusCode) { throw 'source-refused' }
    $settings=New-Object Xml.XmlReaderSettings
    $settings.DtdProcessing='Prohibit'; $settings.XmlResolver=$null; $settings.MaxCharactersInDocument=64000000
    $reader=[Xml.XmlReader]::Create($response.Content.ReadAsStreamAsync().GetAwaiter().GetResult(),$settings)
    $doc=New-Object Xml.XmlDocument
    $doc.XmlResolver=$null; $doc.Load($reader)
    $items=@(foreach ($p in $doc.SelectNodes('/CONTENT/PRICES/PRICE')) {
      if (([string]$p.VENDOR_NAME).Trim() -ine 'AENO') {continue}
      [ordered]@{sku=[string]$p.WIC;money=[string]$p.RETAIL_PRICE;currency=[string]$p.CURRENCY_CODE}
    })
    if (!$items.Count) {throw 'empty-retail-feed'}
    ConvertTo-Json -InputObject ([ordered]@{source='RO-705-PriceAvail';at=[DateTime]::UtcNow.ToString('o');rows=$items}) -Depth 4 -Compress
  } catch {
    throw 'Could not read authenticated RO PriceAvail 705; no prices were written.'
  } finally {
    if($reader){$reader.Dispose()}; if($response){$response.Dispose()}; if($client){$client.Dispose()}
  }
}
