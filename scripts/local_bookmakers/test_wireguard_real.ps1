$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'tunnelbear.ps1') -Action library
$real = Get-Content (Join-Path $PSScriptRoot 'fixtures/wireguard_real_20261202.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$script:passed = 0
function Assert($Condition, $Message) { if (-not $Condition) { throw $Message }; $script:passed++ }
function Get-TunnelBearNativeConnection { return $script:native }
function Get-VpnAdapter { return Select-TunnelBearVpnAdapter $script:adapters $script:native.Protocol }
function Assert-TunnelBearWindow { throw 'Não tocar no programa do Alex' }
function Invoke-PortugalProbe { throw 'Não consultar HTTP neste replay' }
function Adapter($row) {
  $adapter = [pscustomobject]@{ Name=$row.name; Description=$row.description; Id=$row.id;
    OperationalStatus=$row.status; Received=$row.received; Sent=$row.sent }
  $adapter | Add-Member ScriptMethod GetIPv4Statistics { return @{ BytesReceived=$this.Received; BytesSent=$this.Sent } }
  return $adapter
}
$script:adapters = @($real.before.adapters | ForEach-Object {Adapter $_})
$script:native = @{Status='Connected';Country='PT';Protocol='WireGuard';At=$real.proofAt}
$proof = Get-VpnProof
Assert ($proof.Connected -and $proof.Protocol -eq 'WireGuard') 'Prova real WG/PT sem depender de TAP'
$start = Get-TunnelBearVpnBytes
$script:adapters = @($real.after.adapters | ForEach-Object {Adapter $_})
$end = Get-TunnelBearVpnBytes
$wireguard = @($real.after.adapters | Where-Object name -eq 'TunnelBearWireguard')[0]
Assert ($end.receivedBytes -eq $wireguard.received -and $end.sentBytes -eq $wireguard.sent) 'Bytes da placa WireGuard real'
Assert (($end.receivedBytes+$end.sentBytes) -gt ($start.receivedBytes+$start.sentBytes)) 'Contadores reais crescem'
Assert ($end.adapterName -eq 'TunnelBearWireguard') 'Nome próprio do TunnelBear'
$foreign = [pscustomobject]@{Name='OutraVPN';Description='WireGuard Tunnel';OperationalStatus='Up'}
Assert ($null -eq (Select-TunnelBearVpnAdapter @($foreign) 'WireGuard')) 'Outra VPN nunca selecionada'
foreach ($protocol in @('WireGuard','OpenVPN')) {
  $script:native = @{Status='Connected';Country='PT';At=$real.proofAt;Protocol=$protocol}
  if ($protocol -eq 'OpenVPN') {
    $tap = @($real.before.adapters | Where-Object description -eq 'TunnelBear Adapter V9')[0]
    $script:adapters = @(Adapter $tap); $script:adapters[0].OperationalStatus='Up'
  } else { $script:adapters = @($real.after.adapters | ForEach-Object {Adapter $_}) }
  $script:CycleOwnsVpn = $false
  $connection = Connect-TunnelBearPrepared @{Initial=@{Connected=$true}}
  Assert ($connection.Proof.Connected -and -not $connection.ConnectedByCycle) "Alex preservado em $protocol"
  Assert ((Get-TunnelBearProgramDecision @(@{Desktop='Default'}) $script:native) -eq 'preserve') "Programa de Alex preservado em $protocol"
  $script:native.Status='Disconnected'; $script:native.Country=$null
  Assert ((Get-VpnProof -ForDisconnect).Disconnected) "Desconexão nativa prevalece em $protocol"
}
foreach ($failure in $real.failures) {
  $tap = @($real.before.adapters | Where-Object description -eq 'TunnelBear Adapter V9')[0]
  $script:adapters = @(Adapter $tap)
  $script:native = $failure.checks[-1]
  Assert (-not (Get-VpnProof).Connected) ('Falha TAP real preservada: '+$failure.at)
  Assert ((Get-VpnProof -ForDisconnect).Disconnected) ('Limpeza confirmada: '+$failure.at)
}
[pscustomobject]@{passed=$script:passed;externalSends=0;realRecords=$true}|ConvertTo-Json -Compress
