import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { scan } from '../release-scan.mjs';
import { isPrivateEntry, missingPowerShell } from '../verify-repo.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const read = name => JSON.parse(readFileSync(path.join(root, name), 'utf8'));
const local = 'http://127.0.0.1:8097/v1';
const cloud = 'https://your-openai-compatible-provider.example/v1';

test('connection examples match the engine limits and never include a secret binding', () => {
    for (const [file, size] of [
        ['01-gemma4-256k', 262144], ['01b-gemma4-72k-fast', 73728],
        ['01c-gemma4-128k-long', 131072], ['04-cloud-openai-compatible.example', 32768],
    ]) {
        const p = read('presets/' + file + '.json');
        const remote = file.startsWith('04');
        assert.equal(p.custom_url, remote ? cloud : local);
        assert.equal(p.custom_model, remote ? 'your-cloud-model-id' : 'rpbizkit-gemma4-v2-26b-a4b.q8_0');
        assert.equal(p.chat_completion_source, 'custom');
        assert.equal(p.custom_prompt_post_processing, 'semi');
        assert.equal(p.openai_max_context, size);
        assert.ok(p.openai_max_tokens > 0 && p.openai_max_tokens < size);
        assert.equal(p.media_inlining, false);
        assert.equal(p.custom_include_headers, '');
        assert.ok(!Object.keys(p).some(key => /secret|credential|api_key|password/i.test(key)));
    }
});

function shell(command, variables = {}) {
    // Never load a private environment file or call installed model services.
    const env = { ...process.env, LOCAL_ST_ENV: path.join(root, 'runtime/config.example.env'), ...variables };
    return execFileSync(env.PWSH_BIN || 'pwsh', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        '[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ' +
        "$ErrorActionPreference = 'Stop'\n" + command],
    { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
}

const runPowerShell = !missingPowerShell();
if (runPowerShell) test('PowerShell preserves Chinese characters, spaces and GPU settings without starting an engine', () => {
    const keys = ['POLYSTRATA_ROOT', 'POLYSTRATA_LIB_DIR', 'LOCAL_MODELS_DIR', 'GEMMA_DRAFT_MODEL',
        'GEMMA_EXPERT_PROFILE', 'GEMMA_TOKENIZER', 'ST_RUNTIME_DIR'];
    const env = Object.fromEntries(keys.map(name => [name, path.join(root, '测试 sample path', name)]));
    const profiles = JSON.parse(shell('& ./runtime/tavern-gemma4-rp/prepare-profiles.ps1 -Preview | ConvertTo-Json -Depth 8', env));
    assert.deepEqual(profiles.map(p => p.Mode), ['fast', 'long']);
    for (const { Mode, Config: cfg, Target } of profiles) {
        const arg = flag => cfg.args[cfg.args.indexOf(flag) + 1];
        assert.equal(cfg.port, 8097);
        assert.equal(cfg.cwd, env.POLYSTRATA_ROOT);
        assert.deepEqual(cfg.lib_dirs, [env.POLYSTRATA_LIB_DIR]);
        assert.equal(cfg.tokenizer, env.GEMMA_TOKENIZER);
        assert.equal(path.dirname(Target), env.ST_RUNTIME_DIR);
        assert.equal(path.dirname(arg('--model')), env.LOCAL_MODELS_DIR);
        assert.equal(arg('--expert-profile'), env.GEMMA_EXPERT_PROFILE);
        assert.equal(arg('--draft-model'), env.GEMMA_DRAFT_MODEL);
        assert.equal(arg('--max-context'), Mode === 'fast' ? '73728' : '131072');
        assert.equal(arg('--vram-reserve-mib'), '1280');
        assert.equal(arg('--kv'), 'int8');
        assert.ok(cfg.args.includes('--vram-pool'));
        assert.doesNotMatch(JSON.stringify(cfg), /[<>]/);
    }
});

if (runPowerShell) test('GPU launcher refuses busy Guard and a different listener without issuing a stop', () => {
    const output = shell(`
        . ./runtime/tavern-gemma4-rp/gpu-runtime.ps1
        function Get-LoopbackOwner([int]$Port) { [pscustomobject]@{ OwningProcess = 123 } }
        function Read-LocalJson {
            [pscustomobject]@{
                stage = 'P3.5'; instanceId = ('0' * 32); full = $true; proxyOnline = $true
                ready = $true; draining = $false; busy = $true; proxyBusy = $true
                model = 'rpbizkit-gemma4-v2-26b-a4b.q8_0'; loaded = $true; state = 'busy'; inFlight = 1
            }
        }
        function Get-CimInstance { [pscustomobject]@{ CreationDate = [datetime]::Now; ExecutablePath = 'other' } }
        $MossPython = 'python.exe'
        $MossEntry = 'main.py'
        $null = Get-VerifiedGuardHealth -RequireReady
        try { Get-VerifiedGuardHealth -RequireIdle } catch { 'busy' }
        try { Get-MossListener } catch { 'foreign' }
        $GpuModelPorts -join ','
    `);
    assert.deepEqual(output.trim().split(/\r?\n/), ['busy', 'foreign', '8095,8096,8097,8098,8099']);
});

test('the release walk rejects private files and directories before opening them', () => {
    for (const name of [
        'settings.json', 'secrets.json', 'config.yaml', 'config.yml', '.local-scan-rules.json', 'sample.private.json',
        'worlds', 'worldbooks', 'personas', 'characters', 'chats', 'backups', 'node_modules',
        'sample.png', 'sample.jpg', 'sample.jpeg', 'sample.webp', 'sample.gif', 'sample.mp4', 'sample.jsonl',
        'sample.gguf', 'sample.safetensors', 'sample.ckpt',
    ]) {
        assert.ok(isPrivateEntry(name), name);
        assert.ok(isPrivateEntry(name.toUpperCase()), name);
    }
    for (const name of ['config.example.env', 'settings-order.js', 'workflows', 'single.json']) {
        assert.equal(isPrivateEntry(name), false, name);
    }
});

test('structural rules classify synthetic identifiers, paths, network addresses and credentials', () => {
    const email = ['example', 'invalid.example'].join('@');
    const value = 'synthetic_value';
    const quoted = JSON.stringify(value);
    const samples = {
        privacy: [email, encodeURIComponent(email), email.replace('@', '\\u0040'),
            ['S', 1, 5, 21, 1, 2, 3, 4].join('-'), 'desktop-' + value.slice(0, 7), 'laptop-' + value.slice(0, 7)],
        path: [['X:', value].join('\\'), ['X:', value].join('/'), ['Users', value].join('\\'),
            ['', 'home', value].join('/'), ['', 'mnt', value].join('/'), ['', '', 'sample', 'share'].join('\\'),
            ['file:', '', '', value].join('/')],
        network: [[192, 0, 2, 7].join('.'), ['fd00', '', 7].join(':'), [2001, 'db8', '', 7].join(':')],
        secret: ['sk-' + value, 'ghp_' + value, '-----BEGIN ' + 'PRIVATE KEY-----',
            'Bearer ' + value, ['eyJ' + value, value, value].join('.'),
            ['https:', '', 'sample:' + value + '@localhost', 'v1'].join('/'), '?token=' + value],
        credential: [['api_key', quoted].join('='), ['password', quoted].join(': '), ['client_secret', quoted].join('=')],
        assignment: [['export SAMPLE_API_KEY', value].join('='), ['$env:SAMPLE_TOKEN', value].join('='),
            ['PASSWORD', value].join('='), ['SAMPLE_SECRET', value].join('=')],
        vendor: [['https:', '', 'unapproved.example', 'v1'].join('/'),
            ['wss:', '', 'unapproved.example?next=@localhost'].join('/')],
    };
    for (const [category, inputs] of Object.entries(samples)) {
        for (const input of inputs) {
            assert.ok(scan('example', input).some(hit => hit.category === category), category + ' ' + input);
        }
    }
    for (const input of [local, cloud, 'https://registry.npmjs.org/sample/-/sample-1.0.0.tgz',
        'http://[::1]:8080/', 'api_key = "<TEST_VALUE>"', 'Authorization: "Bearer <TEST_VALUE>"']) {
        assert.deepEqual(scan('example', input), []);
    }
});

test('private rules are opt-in, literal, normalized and never printed on failure', t => {
    const dir = mkdtempSync(path.join(import.meta.dirname, 'run-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    // Model both sides of the release boundary without writing outside the test directory.
    const release = path.join(dir, 'release');
    mkdirSync(path.join(release, 'scripts'), { recursive: true });
    copyFileSync(new URL('../release-scan.mjs', import.meta.url), path.join(release, 'scripts/release-scan.mjs'));
    const file = path.join(dir, 'rules.json');
    const localFile = path.join(release, '.local-scan-rules.json');
    const config = {
        privacy: ['synthetic_private_token'], vendor: ['synthetic_vendor_xyz'],
        content: ['synthetic.content'], wholeWords: ['xyz'],
    };
    writeFileSync(file, JSON.stringify(config));
    copyFileSync(file, localFile);
    const input = ['prefixSYNTHETIC_PRIVATE_TOKEN', 'synthetic_vendor_xyz', 'synthetic%2Econtent',
        '(ＸＹＺ)', 'prexyz xyz123 xyz_suffix 文xyz syntheticXcontent'].join('\n');
    function probe(rulesFile) {
        const env = { ...process.env };
        delete env.RELEASE_SCAN_PRIVATE_RULES;
        if (rulesFile) env.RELEASE_SCAN_PRIVATE_RULES = rulesFile;
        const command = 'import { scan } from "./scripts/release-scan.mjs"; console.log(JSON.stringify(scan("fixture", process.argv[1])))';
        return spawnSync(process.execPath, ['--input-type=module', '-e', command, input],
            { cwd: release, env, encoding: 'utf8', windowsHide: true, timeout: 10000 });
    }
    assert.deepEqual(JSON.parse(probe().stdout), []);
    for (const selected of [file, localFile]) {
        const result = probe(selected);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), [
            { line: 1, category: 'privacy' }, { line: 2, category: 'vendor' },
            { line: 3, category: 'content' }, { line: 4, category: 'vendor' },
        ]);
    }
    const publicFile = path.join(release, 'rules.json');
    copyFileSync(file, publicFile);
    assert.notEqual(probe(publicFile).status, 0);
    for (const invalid of ['synthetic_private_token', JSON.stringify({ privacy: [''] }), '{"unknown":[]}']) {
        writeFileSync(file, invalid);
        const failed = probe(file);
        assert.notEqual(failed.status, 0);
        assert.match(failed.stderr, /RELEASE_SCAN_PRIVATE_RULES/);
        assert.doesNotMatch(failed.stderr, /synthetic_private_token|rules\.json/);
    }
});

test('the lockfile pins the declared packages and all tarballs to the public registry', () => {
    const { devDependencies } = read('package.json');
    const { packages } = read('package-lock.json');
    assert.deepEqual(packages[''].devDependencies, devDependencies);
    for (const [name, version] of Object.entries(devDependencies)) {
        assert.equal(packages['node_modules/' + name].version, version);
    }
    for (const [name, pkg] of Object.entries(packages)) {
        if (!name) continue;
        assert.match(pkg.resolved, /^https:\/\/registry\.npmjs\.org\/[^?#]+\.tgz$/);
        assert.match(pkg.integrity, /^sha512-/);
    }
    const cookie = value => '"cookie": ' + JSON.stringify(value);
    assert.deepEqual(scan('package-lock.json', cookie('~0.7.1')), []);
    assert.deepEqual(scan('package-lock.json', cookie('synthetic_value')), [{ line: 1, category: 'credential' }]);
    assert.deepEqual(scan('example', cookie('~0.7.1')), [{ line: 1, category: 'credential' }]);
});
