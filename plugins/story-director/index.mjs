import { capabilities, dismissalChat, RequestError } from './contract.mjs';
import { MediaStore } from './media-store.mjs';
import { patchChat } from './chat-store.mjs';
import { Jobs } from './jobs.mjs';

export const info = Object.freeze({
    id: 'story-director', name: 'Story Director',
    description: 'Local single-image, three-panel comic and image-to-video jobs for SillyTavern.',
});

let service;
export async function exit() {
    const running = service;
    service = undefined;
    await running?.exit();
}

export async function init(router, dependencies) {
    await exit();
    const jobs = service = new Jobs(dependencies);

    function route(method, path, handler, status = 200) {
        router[method](path, async (req, res) => {
            res.set('Cache-Control', 'no-store');
            try {
                const dirs = req.user?.directories;
                if (!dirs?.root || !dirs.userImages || !dirs.files) throw new RequestError(401, 'unauthorized');
                const store = new MediaStore(dirs);
                const independentPost = ['/dismissals', '/dismissals/ack', '/chat/patch'].includes(path);
                if (method === 'post' && !independentPost && status !== 202 && Object.keys(req.body ?? {}).length) throw new RequestError();
                const independent = independentPost || path === '/capabilities' || path === '/comics/:comicId';
                const scan = path === '/health' || path === '/jobs' || status === 202 || path === '/gpu/release';
                const records = independent ? undefined : jobs.recover(store, scan);
                const value = await handler(store, req, records);
                res.status(status).json(value);
            } catch (e) {
                if (e instanceof RequestError) {
                    const body = { error: e.message };
                    if (e.blocker) body.blocker = e.blocker;
                    res.status(e.status).json(body);
                } else res.status(500).json({ error: 'local_service_error' });
            }
        });
    }

    route('get', '/health', (store, req) => jobs.status(store, req.query?.kind === 'video' ? 'video' : 'comic'));
    route('get', '/capabilities', () => capabilities);
    route('post', '/chat/patch', (store, req) => patchChat(req.user.directories, store, req.body));
    route('get', '/dismissals', (store, req) => {
        const chatId = dismissalChat(req.query);
        return { dismissals: store.dismissals().filter(item => item.binding.chatId === chatId) };
    });
    route('post', '/dismissals', (store, req) => store.updateDismissal(req.body));
    route('post', '/dismissals/ack', (store, req) => store.updateDismissal(req.body, true));
    for (const kind of ['comic', 'video']) {
        route('post', '/jobs/' + kind, (store, req) => jobs.start(store, kind, req.body), 202);
    }
    route('get', '/comics/:comicId', (store, req) => store.comic(req.params.comicId));
    route('get', '/jobs/:jobId', (store, req) => jobs.get(store, req.params.jobId));
    route('get', '/jobs', (store, req, records) => ({ jobs: jobs.list(store, req.query ?? {}, records) }));
    route('post', '/jobs/:jobId/cancel', (store, req) => jobs.cancel(store, req.params.jobId));
    route('post', '/jobs/:jobId/ack', (store, req) => jobs.ack(store, req.params.jobId));
    route('post', '/gpu/release', store => jobs.release(store));
}
