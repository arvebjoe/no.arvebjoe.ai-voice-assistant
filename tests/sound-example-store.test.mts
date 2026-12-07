import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pcmToFlacBuffer } from '../src/helpers/audio-encoders.mjs';
import { SoundExampleStore, gitBlobSha } from '../src/helpers/sound-example-store.mjs';
import { SOUND_EXAMPLES, SOUND_EXAMPLE_KEYS, loadSoundExample, __resetSoundExampleCache } from '../src/helpers/sound-examples.mjs';
import { clipMp3, CLIP_MP3_RATE } from '../src/helpers/mp3-clip-cache.mjs';

let flac: Buffer;
let other: Buffer;

async function tinyFlac(freq: number): Promise<Buffer> {
    const n = 2400; // 0.1 s at 24 kHz
    const pcm = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(5000 * Math.sin((2 * Math.PI * freq * i) / 24_000)), i * 2);
    return pcmToFlacBuffer(pcm, { sampleRate: 24_000, channels: 1, bitsPerSample: 16 });
}

/** A fake GitHub: contents API listings + raw downloads, with per-key overrides. */
function fakeGitHub(opts: { content?: Record<string, Buffer>; listSha?: Record<string, string>; apiDown?: boolean } = {}) {
    const calls = { api: 0, raw: [] as string[] };
    const contentOf = (key: string) => opts.content?.[key] ?? flac;
    const impl = vi.fn(async (url: string) => {
        if (url.startsWith('https://api.github.com/')) {
            calls.api++;
            if (opts.apiDown) return { ok: false, status: 403, json: async () => ({}) };
            const keys = url.includes('/animals?') ? SOUND_EXAMPLES.animals : SOUND_EXAMPLES.instruments;
            return {
                ok: true, status: 200,
                json: async () => keys.map((k) => ({ type: 'file', name: `${k}.flac`, sha: opts.listSha?.[k] ?? gitBlobSha(contentOf(k)) })),
            };
        }
        const key = url.split('/').pop()!.replace('.flac', '');
        calls.raw.push(key);
        const data = contentOf(key);
        return { ok: true, status: 200, arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) };
    });
    return { impl: impl as any, calls };
}

describe('SoundExampleStore', () => {
    let dir: string;

    beforeAll(async () => {
        flac = await tinyFlac(440);
        other = await tinyFlac(660);
    });

    beforeEach(async () => {
        dir = await fs.mkdtemp(join(tmpdir(), 'sound-store-'));
        __resetSoundExampleCache();
    });

    afterEach(async () => {
        await fs.rm(dir, { recursive: true, force: true });
    });

    const makeStore = (impl: any) => new SoundExampleStore(() => dir, impl, 0);

    it('first sync downloads every clip and pre-encodes its MP3', async () => {
        const gh = fakeGitHub();
        const result = await makeStore(gh.impl).sync();
        expect(result).toMatchObject({ downloaded: SOUND_EXAMPLE_KEYS.length, encoded: SOUND_EXAMPLE_KEYS.length, failed: 0, checkedRemote: true });
        expect(gh.calls.api).toBe(2);

        const store = makeStore(gh.impl); // fresh instance reads the manifest from disk
        expect(await store.readFlac('cow')).toEqual(flac);
        const mp3 = await store.readMp3('violin');
        expect(mp3?.length).toBeGreaterThan(0);
    }, 60_000);

    it('a later start only checks the listing and downloads nothing unchanged', async () => {
        await makeStore(fakeGitHub().impl).sync();
        const gh = fakeGitHub();
        const result = await makeStore(gh.impl).sync();
        expect(result).toMatchObject({ downloaded: 0, encoded: 0, failed: 0, checkedRemote: true });
        expect(gh.calls.raw).toEqual([]);
    }, 60_000);

    it('downloads and re-encodes only the clip whose sha changed on GitHub', async () => {
        await makeStore(fakeGitHub().impl).sync();
        const gh = fakeGitHub({ content: { cow: other } });
        const result = await makeStore(gh.impl).sync();
        expect(gh.calls.raw).toEqual(['cow']);
        expect(result).toMatchObject({ downloaded: 1, encoded: 1 });
        expect(await makeStore(gh.impl).readFlac('cow')).toEqual(other);
    }, 60_000);

    it('keeps what it has when GitHub cannot be listed, and only fetches what is missing', async () => {
        await makeStore(fakeGitHub().impl).sync();
        await fs.rm(join(dir, 'animals', 'dog.flac'));
        const gh = fakeGitHub({ apiDown: true, content: { cow: other } });
        const result = await makeStore(gh.impl).sync();
        expect(result.checkedRemote).toBe(false);
        expect(gh.calls.raw).toEqual(['dog']);
        expect(await makeStore(gh.impl).readFlac('cow')).toEqual(flac); // not replaced blindly
    }, 60_000);

    it('refuses a download whose content does not match the listed sha', async () => {
        const gh = fakeGitHub({ listSha: { cow: 'f'.repeat(40) } });
        const result = await makeStore(gh.impl).sync();
        expect(result.failed).toBe(1);
        expect(await makeStore(gh.impl).readFlac('cow')).toBeNull();
    }, 60_000);

    it('loadSoundExample uses the local copy (no WAN) and its MP3 (no encode)', async () => {
        const store = makeStore(fakeGitHub().impl);
        await store.sync();
        const fetchMock = vi.fn();
        const clip = await loadSoundExample('cow', fetchMock as any, store);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(await clipMp3(clip.pcm, 24_000, CLIP_MP3_RATE)).toEqual(await store.readMp3('cow'));
    }, 60_000);
});
