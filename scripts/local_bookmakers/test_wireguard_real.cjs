const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const real = require('./fixtures/wireguard_real_20261202.json');
const { parseConnectionLines, connectionState } = require('./tunnelbear_native.cjs');
const { failureCodeFor } = require('../../functions/tunnelbear_states');
const rows = real.logs.flatMap(log => parseConnectionLines(log.text, log.source));
test('conexão WireGuard real: Connected/PT pelo registro, seguida de Disconnected', () => {
  const state = connectionState(rows, Date.parse(real.proofAt));
  assert.equal(state.Status, 'Connected');
  assert.equal(state.Country, 'PT');
  assert.equal(state.Protocol, 'WireGuard');
  const end = connectionState(rows, Date.parse('2026-12-02T18:45:00Z'));
  assert.equal(end.Status, 'Disconnected');
  assert.equal(end.Country, null);
});
for (const failure of real.failures) test(`falha TAP real ${failure.at} continua identificada`, () => {
  assert.equal(failureCodeFor(failure.stateLines, 'adaptador Down'), failure.expected);
  assert.ok(failure.checks.some(c => c.Status === 'Connecting'));
  assert.equal(failure.checks.at(-1).Status, 'Disconnected');
});
test('contadores reais, prova nos dois protocolos e conexão de Alex preservada', () => {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(__dirname, 'test_wireguard_real.ps1')], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout.trim());
  assert.ok(report.passed >= 20);
  assert.equal(report.externalSends, 0);
});
