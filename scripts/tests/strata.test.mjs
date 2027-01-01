import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { missingPowerShell } from '../verify-repo.mjs';

function run(command, args, name) {
    const file = fileURLToPath(new URL(name, import.meta.url));
    return execFileSync(command, [...args, file], { encoding: 'utf8', windowsHide: true, timeout: 25000 });
}
test('worker checks component identity, rollback and eight offline configurations', () => {
    const python = process.platform === 'win32' ? 'python' : 'python3';
    assert.match(run(python, ['-I', '-B'], './strata-fixture.py'), /Verified offline/);
});
if (!missingPowerShell()) test('refuse busy, stale, replaced and external workers and occupied GPU slots', () => {
    assert.match(run(process.env.PWSH_BIN || 'pwsh', ['-NoProfile', '-NonInteractive', '-File'],
        './strata-fixture.ps1'), /Verified ownership/);
});
