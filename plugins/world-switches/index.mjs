import { hash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const sanitize = require('sanitize-filename');
const { sync: writeAtomic } = require('write-file-atomic');

export const info = {
    id: 'world-switches',
    name: 'World Info entry switches',
    description: 'Apply a revision-checked change to entry switches in the current account.',
};

function reject(status) {
    return { status, body: { ok: false } };
}

// The host also writes World Info synchronously. Keep the final read, comparison
// and write in one turn of the same server process. Never accept a client book.
export function operate(directory, body, update) {
    const { name, revision, enabled } = body ?? {};
    if (typeof name !== 'string' || !name.trim() || name === '.' || name === '..' ||
        sanitize(name + '.json') !== name + '.json' || path.basename(name) !== name) return reject(400);
    if (update && (typeof enabled !== 'boolean' || typeof revision !== 'string' ||
        !/^[0-9a-f]{64}$/.test(revision))) return reject(400);

    try {
        const root = fs.realpathSync(directory);
        const file = path.resolve(root, name + '.json');
        if (path.dirname(file) !== root) return reject(400);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return reject(400);
        const raw = fs.readFileSync(file);
        let current = hash('sha256', raw);
        if (update && current !== revision) return reject(409);
        const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
        if (!data?.entries || typeof data.entries !== 'object') return reject(422);

        let changed = false;
        if (update) {
            const rows = Object.values(data.entries);
            const original = data.originalData?.entries;
            if (original !== undefined && !Array.isArray(original)) return reject(422);
            for (const list of [rows, original ?? []]) {
                for (const entry of list) {
                    if (entry == null) continue;
                    if (typeof entry !== 'object' || Array.isArray(entry)) return reject(422);
                    const field = list === rows ? 'disable' : 'enabled';
                    const value = field === 'disable' ? !enabled : enabled;
                    if (entry[field] !== value) {
                        entry[field] = value;
                        changed = true;
                    }
                }
            }
            if (changed) {
                const bytes = JSON.stringify(data, null, 4);
                writeAtomic(file, bytes);
                current = hash('sha256', bytes);
            }
        }
        return { status: 200, body: { ok: true, data, revision: current, changed } };
    } catch (error) {
        if (error?.code === 'ENOENT') return reject(404);
        return reject(error instanceof SyntaxError ? 422 : 500);
    }
}

export async function init(router) {
    for (const [endpoint, update] of [['/snapshot', false], ['/apply', true]]) {
        router.post(endpoint, (req, res) => {
            const directory = req.user?.directories?.worlds;
            if (!directory) return res.sendStatus(403);
            const { status, body } = operate(directory, req.body, update);
            return res.status(status).set('Cache-Control', 'no-store').json(body);
        });
    }
}
export async function exit() {}
