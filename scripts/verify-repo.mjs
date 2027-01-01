import { hash } from 'node:crypto';
import { readdirSync, readFileSync, lstatSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { scan } from './release-scan.mjs';

const root = path.resolve(import.meta.dirname, '..');
const licenseHash = 'f02b4bab18a707d82c0253ecec0a57a420dfbb64fac26c5f3b0994c5ce92fb1c';
const files = new Map();
const directories = new Set();
const failures = [];
let leaks = 0;
let jsonCount = 0;
let batchCount = 0;
let lfCount = 0;
let owner;
const groups = [
    'plugins/story-director', 'extensions/story-director', 'runtime/mvu-cpu', 'extensions/p22-guard', 'plugins/gemma-guard', 'scripts',
];
const hostSuites = {
    'plugins/story-director/tests/local.test.mjs': ['ws'],
    'plugins/story-director/tests/routes.test.mjs': ['express', 'ffmpeg', 'ffprobe'],
    'extensions/story-director/tests/ui.test.mjs': ['css-select', 'htmlparser2', '@adobe/css-tools'],
};
const required = [
    'LICENSE', 'README.md', 'THIRD_PARTY_NOTICES.md', 'SECURITY.md', '.gitignore', '.gitattributes',
    'package.json', 'package-lock.json', '.github/workflows/verify.yml', ...Object.keys(hostSuites),
    'runtime/strata/manage.ps1', 'runtime/strata/ownership.ps1', 'runtime/strata/worker.py',
    'runtime/launchers/close-everything.ps1', 'runtime/launchers/Close Everything.cmd',
    'runtime/launchers/start-qwen4.cmd', 'runtime/launchers/start-amuse.cmd',
    'extensions/local-profile-switch/index.js', 'extensions/local-profile-switch/manifest.json',
    'extensions/local-profile-switch/target.json', 'extensions/local-profile-switch/routes.json',
    'extensions/world-switches/index.js', 'extensions/world-switches/manifest.json',
    'integrations/memory-policy.mjs', 'docs/MEMORY.md', 'scripts/tests/memory-policy.test.mjs',
    'extensions/p22-guard/health.js', 'extensions/p22-guard/regenerate.js', 'extensions/p22-guard/index.js',
    'extensions/p22-guard/tests/connections.test.mjs', 'extensions/p22-guard/tests/health.test.mjs',
    'plugins/world-switches/index.mjs', 'scripts/tests/world-switches.test.mjs', 'scripts/tests/story-notes.test.mjs',
    'extensions/local-story/index.js', 'extensions/local-story/route.js',
    'extensions/world-switches/entries.js', 'extensions/world-switches/zh-cn.json',
    'scripts/tests/local-extensions.test.mjs', 'scripts/tests/strata.test.mjs',
    'scripts/tests/strata-fixture.ps1', 'scripts/tests/strata-fixture.py',
    'docs/STRATA.md', 'docs/EXTENSIONS.md',
    'runtime/config.example.env', 'runtime/mvu-cpu/mvu-cpu-server.mjs',
    'runtime/launchers/local-service.ps1', 'runtime/launchers/start-moss-safe.ps1', 'runtime/launchers/stop-comfyui.ps1',
    'runtime/tavern-gemma4-rp/tavern-gemma4.ps1', 'runtime/tavern-gemma4-rp/gpu-runtime.ps1',
    'extensions/local-story/manifest.json', 'extensions/p22-guard/settings-order.js',
    ...['ARCHITECTURE', 'CLOUD-HYBRID-GUIDE', 'BENCHMARKS-4090', 'SANITIZATION-POLICY',
        'WORKFLOW-CUSTOMIZATION'].map(n => 'docs/' + n + '.md'),
    ...['anime3', 'single', 'stylized-fast', 'stylized-hq', 'wan22-i2v', 'minimax-h3-i2v'].map(n => 'workflows/' + n + '.json'),
    ...['01-gemma4-256k', '01b-gemma4-72k-fast', '01c-gemma4-128k-long',
        '04-cloud-openai-compatible.example'].map(n => 'presets/' + n + '.json'),
];

// Never open private host data. Its mere presence fails the release, even when ignored by Git.
const privateName = /^(?:\.env(?:\..*)?|.*\.local\.env|\.state|\.aws|\.codex|\.agents|credentials.*|secrets?.*|settings\.json|config\.ya?ml|\.local-scan-rules\.json|.*\.private\.json|data|worlds|worldbooks|personas|backups?|(?:group[ -]?)?chats?|characters?|avatars?|logs?|profiles?|node_modules|\.git)$/i;
const privateExtension = /\.(?:log|jsonl|db|sqlite|pem|key|pfx|zip|png|webp|jpg|jpeg|gif|mp4|gguf|safetensors|ckpt)$/i;
export function isPrivateEntry(name) {
    return privateName.test(name) || privateExtension.test(name);
}

function walk(rel = '') {
    directories.add(rel);
    for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true })) {
        const name = rel ? rel + '/' + entry.name : entry.name;
        if (name === '.git' && entry.isDirectory()) continue; // Git internals are outside the release.
        const badName = scan('path', name).length;
        if (badName || isPrivateEntry(entry.name) || entry.isSymbolicLink()) {
            failures.push('Private, linked or unsafe entry in ' + (rel || 'root') + ' (name withheld)');
            leaks += Math.max(1, badName);
            continue;
        }
        if (entry.isDirectory()) { walk(name); continue; }
        const file = path.join(root, name);
        const info = lstatSync(file);
        if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 * 1024) {
            failures.push('Unexpected file type, hard link or oversized file: ' + name);
            continue;
        }
        const bytes = readFileSync(file);
        let text;
        try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
        catch { failures.push('Invalid UTF-8: ' + name); continue; }
        if (!text || /[\0\uFEFF]/.test(text)) failures.push('Empty, binary or BOM: ' + name);
        files.set(name, text);
        if (/\.(cmd|bat)$/i.test(name)) {
            batchCount++;
            if (/[^\x09\x0a\x0d\x20-\x7e]|(?<!\r)\n|\r(?!\n)/.test(text) || !text.endsWith('\r\n')) {
                failures.push('Expected ASCII and CRLF: ' + name);
            }
        } else {
            lfCount++;
            if (text.includes('\r') || !text.endsWith('\n')) failures.push('Expected LF: ' + name);
        }
        if (/\.json$/i.test(name)) {
            jsonCount++;
            try { JSON.parse(text); } catch { failures.push('Invalid JSON: ' + name); }
        }
        if (name === 'LICENSE') {
            if (hash('sha256', bytes) !== licenseHash ||
                !text.startsWith('MIT + No Capture License (MITNC-1.1)\nSPDX-License-Identifier: LicenseRef-MITNC-1.1\n')) {
                failures.push('LICENSE differs from the original release');
            } else owner = text.match(/^Copyright \(c\) 2026 (\w+)$/m)?.[1];
        }
    }
}
function requireClean() {
    if (!failures.length) return;
    for (const failure of failures.slice(0, 20)) console.error(failure);
    console.error('Release rejected. Issues:', failures.length);
    process.exit(1);
}

function checkRelease() {
    walk();
    for (const name of required) if (!files.has(name)) failures.push('Missing ' + name);
    for (const [name, text] of files) {
        for (const hit of scan(name, text, owner)) {
            failures.push(name + ':' + hit.line + ' [' + hit.category + ']');
            leaks++;
        }
    }
    console.log('Files:', files.size, '| leak findings:', leaks, '| JSON:', jsonCount, '| LF:', lfCount, '| ASCII CRLF:', batchCount);
    requireClean();
    console.log('MITNC-1.1 and SPDX intact. SHA-256:', licenseHash);
}

const env = { ...process.env, TMP: root, TEMP: root, TMPDIR: root,
    POWERSHELL_TELEMETRY_OPTOUT: '1', POWERSHELL_UPDATECHECK: 'Off' };
// Run tests against the public graphs, independent of an active deployment.
for (const key of Object.keys(env)) {
    if (/^(STORY_DIRECTOR_|MVU_CPU_|COMFY_WORKFLOWS_DIR$|NODE_OPTIONS$|NODE_COMPILE_CACHE$|FFREPORT$|RELEASE_SCAN_PRIVATE_RULES$)/i.test(key)) delete env[key];
}
if (env.ST_ROOT) env.NODE_PATH = [path.join(env.ST_ROOT, 'node_modules'), env.NODE_PATH].filter(Boolean).join(path.delimiter);

function run(command, args, input) {
    const result = spawnSync(command, args, { input, encoding: 'utf8', windowsHide: true,
        cwd: root, env, timeout: 180000, maxBuffer: 16 * 1024 * 1024 });
    if (result.error) throw new Error(path.basename(command) + ' failed: ' + result.error.code);
    if (result.status !== 0) {
        const lines = (result.stdout + '\n' + result.stderr).split(/\r?\n/);
        const detail = lines.filter(line => /not ok|error:|Error|Cannot find|\.ps1:/.test(line)).slice(0, 12);
        console.error((detail.length ? detail : lines.slice(-16)).join('\n'));
        throw new Error('Command failed: ' + path.basename(command) + ' ' + args[0]);
    }
    return result.stdout;
}

// Only a missing executable is optional. A broken installation or a parse error must fail.
export function missingPowerShell() {
    return process.platform !== 'win32' && spawnSync(env.PWSH_BIN || 'pwsh', ['-Version'], {
        cwd: root, env, stdio: 'ignore', timeout: 10000,
    }).error?.code === 'ENOENT';
}

function checkSyntax(skipPowerShell) {
    const names = [...files.keys()];
    const powershell = names.filter(n => /\.ps1$/i.test(n));
    if (skipPowerShell) console.warn('SKIP PowerShell AST and launcher tests | missing: pwsh');
    else run(env.PWSH_BIN || 'pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        '[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ' + `
    $ErrorActionPreference = 'Stop'
    $count = 0
    foreach ($file in ([Console]::In.ReadToEnd() | ConvertFrom-Json)) {
        $errors = $null
        [void][Management.Automation.Language.Parser]::ParseFile((Resolve-Path -LiteralPath $file).Path, [ref]$null, [ref]$errors)
        foreach ($issue in $errors) {
            Write-Output ("{0}:{1} {2}" -f $file, $issue.Extent.StartLineNumber, $issue.ErrorId)
            $count++
        }
    }
    if ($count) { exit 1 }
`], JSON.stringify(powershell));
    const scripts = names.filter(n => /\.(?:c?js|mjs)$/i.test(n));
    for (const file of scripts) run(process.execPath, ['--check', file]);
    console.log('PowerShell AST:', skipPowerShell ? 'skipped' : powershell.length,
        '| JavaScript:', scripts.length, '| parse errors: 0 | line-ending errors: 0');
    return scripts;
}

function unavailableSuites(strict) {
    const missing = new Set();
    const require = createRequire(import.meta.url);
    const paths = [root, env.ST_ROOT].filter(Boolean);
    for (const name of Object.keys(JSON.parse(files.get('package.json')).devDependencies)) {
        try { require.resolve(name, { paths }); }
        catch (error) {
            if (error.code !== 'MODULE_NOT_FOUND') throw error;
            missing.add(name);
        }
    }
    for (const bin of ['ffmpeg', 'ffprobe']) {
        // Forward only the media overrides, using the names read by the plugin.
        const key = bin.toUpperCase() + '_BIN';
        env[key] = process.env['STORY_DIRECTOR_' + bin.toUpperCase()] || env[key] || bin;
        const probe = spawnSync(env[key], ['-version'], {
            cwd: root, env, windowsHide: true, stdio: 'ignore', timeout: 10000,
        });
        if (probe.error?.code === 'ENOENT') missing.add(bin);
        else if (probe.status !== 0) failures.push(bin + ' failed its version check');
    }
    const omitted = new Set();
    for (const [file, needs] of Object.entries(hostSuites)) {
        const absent = needs.filter(name => missing.has(name));
        if (!absent.length) continue;
        console.warn(strict ? 'BLOCKED' : 'SKIP', file, '| missing:', absent.join(', '));
        omitted.add(file);
    }
    if (missing.size) {
        console.warn('Set NODE_PATH or ST_ROOT for host modules and STORY_DIRECTOR_FFMPEG / STORY_DIRECTOR_FFPROBE or PATH for media tools.');
        if (strict) failures.push('Strict verification requires all host dependencies.');
        else console.warn('Running available suites only. Use --strict for release verification.');
    }
    requireClean();
    return omitted;
}

function runTests(scripts, omitted) {
    const tests = scripts.filter(n => /\.test\.(?:mjs|js|cjs)$/i.test(n) && !omitted.has(n));
    let total = 0;
    for (const group of [...groups, 'other']) {
        const suite = tests.filter(n => (groups.find(folder => n.startsWith(folder + '/tests/')) || 'other') === group);
        if (!suite.length && group === 'other') continue;
        if (!suite.length) throw new Error('No tests for ' + group);
        const output = run(process.execPath, ['--test', '--test-reporter=tap', ...suite]);
        const count = key => Number(output.match(new RegExp('^# ' + key + ' (\\d+)', 'm'))?.[1]);
        const pass = count('pass');
        if (!pass || pass !== count('tests') || ['fail', 'skipped', 'cancelled', 'todo'].some(key => count(key) !== 0)) {
            throw new Error('Incomplete test run: ' + group);
        }
        total += pass;
        console.log(group, suite.length + ' files', pass + '/' + pass, 'passed');
    }
    return total;
}

// Catch any residue or mutation from a test or a concurrent build.
let verified = 0;
function compareTree(rel = '') {
    for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true })) {
        const name = rel ? rel + '/' + entry.name : entry.name;
        if (name === '.git' && entry.isDirectory()) continue;
        if (entry.isDirectory() && directories.has(name)) { compareTree(name); continue; }
        if (!entry.isFile() || !files.has(name) || lstatSync(path.join(root, name)).nlink !== 1 ||
            !readFileSync(path.join(root, name)).equals(Buffer.from(files.get(name)))) {
            throw new Error('The release tree changed during verification. Inspect the worktree.');
        }
        verified++;
    }
}

if (import.meta.main) {
    const strict = process.argv.includes('--strict');
    checkRelease();
    const skipPowerShell = !strict && missingPowerShell();
    const scripts = checkSyntax(skipPowerShell);
    const omitted = unavailableSuites(strict);
    const total = runTests(scripts, omitted);
    compareTree();
    if (verified !== files.size) throw new Error('Release files disappeared during verification.');
    console.log('Rechecked', verified, 'files after tests. No residue or byte changes.');
    const skips = [];
    if (omitted.size) skips.push(omitted.size + ' host-dependent suites skipped');
    if (skipPowerShell) skips.push('PowerShell checks skipped');
    console.log('PASS', total + '/' + total, 'tests | 0 failed |', skips.join(', ') || '0 skipped', '| 0 leaks');
}
