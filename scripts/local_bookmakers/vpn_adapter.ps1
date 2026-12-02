# Only TunnelBear's own interfaces; never another application's WireGuard tunnel.
function Select-TunnelBearVpnAdapter($Adapters, [string]$Protocol = '') {
  $candidates = @($Adapters | Where-Object {
    $_.Description -eq 'TunnelBear Adapter V9' -or
    ($_.Name -eq 'TunnelBearWireguard' -and $_.Description -eq 'WireGuard Tunnel')
  })
  if ($Protocol -eq 'WireGuard') {
    $candidates = @($candidates | Where-Object { $_.Name -eq 'TunnelBearWireguard' })
  } elseif ($Protocol -eq 'OpenVPN') {
    $candidates = @($candidates | Where-Object { $_.Description -eq 'TunnelBear Adapter V9' })
  }
  $active = @($candidates | Where-Object { $_.OperationalStatus.ToString() -eq 'Up' })
  if ($active.Count -gt 1) { throw 'Adaptador TunnelBear ativo ambíguo.' }
  if ($active.Count -eq 1) { return $active[0] }
  return $candidates | Select-Object -First 1
}

function Get-VpnAdapter {
  $protocol = $null
  try {
    if (Get-Command Get-TunnelBearNativeConnection -ErrorAction SilentlyContinue) {
      $protocol = (Get-TunnelBearNativeConnection).Protocol
    } else {
      $native = & 'C:\Program Files\nodejs\node.exe' (Join-Path $PSScriptRoot 'tunnelbear_native.cjs')
      if ($LASTEXITCODE -eq 0) { $protocol = ($native | ConvertFrom-Json).Protocol }
    }
  } catch {}
  return Select-TunnelBearVpnAdapter ([System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) $protocol
}

function Get-TunnelBearVpnBytes {
  $adapter = Get-VpnAdapter
  if (-not $adapter) { throw 'Adaptador TunnelBear não encontrado.' }
  $stats = $adapter.GetIPv4Statistics()
  [pscustomobject]@{
    receivedBytes = [double]$stats.BytesReceived
    sentBytes = [double]$stats.BytesSent
    adapterName = $adapter.Name
    adapterDescription = $adapter.Description
    adapterId = $adapter.Id
    protocol = $(if ($adapter.Name -eq 'TunnelBearWireguard') { 'WireGuard' } else { 'OpenVPN' })
  }
}
