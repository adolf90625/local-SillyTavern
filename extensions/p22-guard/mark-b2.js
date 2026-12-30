// In p22-guard/index.js import { yaml } from '/lib.js', then use
// const markRequest = createMarkRequest(yaml). No settings or fetch side effects.
const marker = 'X-ST-Guard-Op';
const conflict = Symbol('conflict');
const invalid = Symbol('invalid');
const token = /^[!#$%&'*+.^_\x60|~0-9A-Za-z-]+$/;
const safeValue = value => value === null || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))
    || (typeof value === 'string' && !/[^\t\x20-\x7e\x80-\xff]/.test(value));

function parse(yaml, source) {
    // parseDocument retains syntax errors and multi-document detection. The
    // default parse() warning path can print the source, including credentials.
    const doc = yaml.parseDocument(source, { prettyErrors: false, logLevel: 'error' });
    if (doc.errors.length || doc.warnings.length) throw invalid;
    return doc.toJS({ maxAliasCount: 100 });
}

function parseHeaders(yaml, source) {
    const result = Object.create(null);
    if (source == null || source === '') return result;
    if (typeof source !== 'string') throw invalid;
    const data = parse(yaml, source);
    if (data === null) return result;
    // Match SillyTavern mergeObjectWithYaml: a mapping or a sequence of
    // mappings, merged in order. Never assign untrusted keys to Object.prototype.
    for (const map of Array.isArray(data) ? data : [data]) {
        if (map === null || typeof map !== 'object' || Object.getPrototypeOf(map) !== Object.prototype) throw invalid;
        for (const [name, value] of Object.entries(map)) {
            if (name.toLowerCase() === 'x-st-guard-op') throw conflict;
            if (!token.test(name) || /^(?:__proto__|constructor|prototype)$/i.test(name)) throw invalid;
            if (!(Array.isArray(value) ? value.every(safeValue) : safeValue(value))) throw invalid;
            result[name] = value;
        }
    }
    return result;
}

function operationId(t) {
    // Android Chrome permits getRandomValues on LAN HTTP, but not randomUUID.
    const id = t.op ?? Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)),
        x => x.toString(16).padStart(2, '0')).join('');
    if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) throw invalid;
    return id;
}

export function createMarkRequest(yaml) {
    return function markRequest(t, req, init) {
        try {
            const headers = new Headers(init.headers);
            if (headers.has(marker)) throw conflict;
            const custom = parseHeaders(yaml, req.custom_include_headers);
            const id = operationId(t);
            headers.set(marker, id);
            custom[marker] = id;
            // A JSON flow mapping is legal YAML and keeps even an all-digit ID
            // quoted. Only the transient request is serialized, never settings.
            const encoded = JSON.stringify(custom);
            const verified = parse(yaml, encoded);
            if (verified[marker] !== id || JSON.stringify(verified) !== encoded) throw invalid;
            const body = JSON.stringify({ ...req, custom_include_headers: encoded });
            const marked = { ...init, headers, body, signal: t.ac.signal };
            t.op = id;
            return marked;
        } catch (err) {
            // Never expose parser diagnostics, header values, exception causes or IDs.
            throw new Error(err === conflict ? '请求标识冲突' : '无法安全添加请求标识，请检查自定义请求头。');
        }
    };
}
