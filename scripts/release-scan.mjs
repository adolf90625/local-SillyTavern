import { readFileSync, realpathSync } from 'node:fs';
import { isIPv6 } from 'node:net';
import path from 'node:path';

const normalize = value => value.normalize('NFKC').toLowerCase();

// Load only the explicitly selected local file. Never expose its path or contents in errors.
function loadPrivateRules() {
    const file = process.env.RELEASE_SCAN_PRIVATE_RULES;
    if (!file) return [];
    try {
        const resolved = realpathSync(file);
        const relative = path.relative(path.resolve(import.meta.dirname, '..'), resolved);
        if (!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep) &&
            path.basename(resolved) !== '.local-scan-rules.json') throw new Error();
        const config = JSON.parse(readFileSync(resolved, 'utf8').replace(/^\uFEFF/, ''));
        if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error();
        return Object.entries(config).map(([category, values]) => {
            if (!['privacy', 'vendor', 'content', 'wholeWords'].includes(category) ||
                !Array.isArray(values) || !values.every(value => typeof value === 'string' && value.trim())) {
                throw new Error();
            }
            const words = values.map(normalize);
            if (category === 'wholeWords') {
                const patterns = words.map(word => new RegExp('(?<![\\p{L}\\p{M}\\p{N}_])' +
                    RegExp.escape(word) + '(?![\\p{L}\\p{M}\\p{N}_])', 'u'));
                return ['vendor', line => patterns.some(pattern => pattern.test(line))];
            }
            return [category, line => words.some(word => line.includes(word))];
        });
    } catch {
        throw new Error('Cannot read or validate RELEASE_SCAN_PRIVATE_RULES.');
    }
}
const privateRules = loadPrivateRules();

// Public links, fixed local services and reserved test domains only.
const publicHosts = new Set([
    'localhost', '127.0.0.1', '[::1]', 'github.com', 'docs.sillytavern.app', 'registry.npmjs.org',
    'docs.nvidia.com', 'ai.google.dev', 'ffmpeg.org', 'ejs.co', 'img.shields.io', 'your-openai-compatible-provider.example',
    'images.example', 'invalid.example', 'remote.example', 'test.example',
]);
const rules = {
    privacy: /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b|\bs-1-5-21-(?:\d+-){3}\d+|(?:^|\W)(?:desktop|laptop)-[a-z0-9]{6,}\b/i,
    path: /(?:^|[^a-z0-9])[a-z]:[\\/]|(?:^|[^\w])(?:users[\\/]+|home\/)[\w.-]+|(?:^|[\s"'])(?:\/(?:mnt|root|opt|var|volumes)\/|\\\\[^.\\\s][\w.-]+\\[a-z0-9])|file:\/\//i,
    network: /(?<![\d.])(?!(?:127\.0\.0\.1|0\.0\.0\.0)(?!\d))(?:\d{1,3}\.){3}\d{1,3}(?![\d.])|\b(?:fd[0-9a-f]{2}|fc[0-9a-f]{2}|fe[89ab][a-f0-9]):[a-f0-9:]+/i,
    secret: /(?:\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|akia|aiza)[a-z0-9_-]{12,}|-----begin [\w ]*private key-----|\bbearer\s+[a-z0-9._~+/-]{8,}|\beyj[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,}|https?:\/\/[^/\s'"]+:[^/\s'"]+@|[?&](?:key|token|signature|sig)=[\w.-]{5,})/i,
    credential: /(?:^|[^a-z0-9])(?:[a-z0-9]+_)*(?:api[_-]?key|password|passwd|access[_-]?token|client[_-]?secret|authorization|token|secret|cookie)["']?\s*[:=]\s*["'](?!<[\w-]+>|bearer (?:<[\w-]+>)?['"])(?:[^'"\r\n]{1,})['"]/i,
    assignment: /^\s*(?:export\s+|\$env:)?[a-z0-9_]*(?:api_?key|secret|password|passwd|_token)\s*=\s*(?!\s*$|<[\w-]+>\s*$)[a-z0-9_+./=-]+/i,
};

export function scan(name, source, owner = '') {
    const findings = [];
    const id = owner.toLowerCase();
    let index = 0;
    for (const raw of source.split(/\r?\n/)) {
        index++;
        const decoded = raw.replace(/(?:%[0-9a-f]{2})+/gi, encoded => {
            try { return decodeURIComponent(encoded); } catch { return encoded; }
        });
        let line = normalize(decoded.replace(/\\u([a-f0-9]{4})|\\x([a-f0-9]{2})/gi,
            (_, a, b) => String.fromCharCode(parseInt(a || b, 16))));
        if (name === 'LICENSE' && line === 'copyright (c) 2026 ' + id) line = '';
        if (id) {
            const link = 'github.com/' + id + '/local-sillytavern';
            line = line.replaceAll(link, (match, offset) => {
                const suffix = line[offset + match.length] || '';
                return /[a-z0-9._-]/i.test(suffix) ? match : 'github.com/project';
            });
        }
        const matches = new Set();
        for (const [category, rule] of Object.entries(rules)) {
            // Express declares a dependency named "cookie" with an npm version range.
            if (category === 'credential' && name === 'package-lock.json' &&
                /^\s*"cookie":\s*"[~^]\d+\.\d+\.\d+",?\s*$/.test(line)) continue;
            if (rule.test(line)) matches.add(category);
        }
        for (const [address] of line.matchAll(/(?<![:\w\]])(?:[a-f0-9]{0,4}:){2,7}[a-f0-9]{0,4}(?![\w:])/g)) {
            if (isIPv6(address) && !/^(?:0*:){2,7}0*1?$/.test(address)) matches.add('network');
        }
        for (const [, host] of line.matchAll(/(?:https?|wss?):\/\/(?:[^/?#@\s'"]+@)?(\[[a-f0-9:.]+\]|[a-z0-9.-]+)/g)) {
            if (!publicHosts.has(host)) matches.add('vendor');
        }
        for (const [category, matchesLine] of privateRules) if (matchesLine(line)) matches.add(category);
        for (const category of matches) findings.push({ line: index, category });
    }
    return findings;
}
