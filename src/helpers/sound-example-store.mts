import { promises as fs } from 'fs';
import { createHash } from 'crypto';
import { dirname } from 'path';
import { audioDir } from './file-helper.mjs';
import { flacToPcmBuffer, pcmToMp3Buffer } from './audio-encoders.mjs';
import { resamplePcm16Mono } from './wav.mjs';
import { CLIP_MP3_RATE } from './mp3-clip-cache.mjs';
import {
    SOUND_EXAMPLES, SOUND_EXAMPLES_SOURCE, SoundExampleCategory, LocalClipSource, soundExampleCategory,
    soundExampleUrl,
} from './sound-examples.mjs';
import { createLogger } from './logger.mjs';

const log = createLogger('SOUND_STORE');

/**
 * The sound-example clips, kept on the Homey.
 *
 * Without this every first "what does a violin sound like?" after a restart
 * paid a WAN fetch (~1-3 s), and a Flow reply paid an MP3 encode of the clip.
 * At app start sync() brings a copy of every clip into /userdata/sound-examples
 * and pre-encodes each one to the Flow MP3 rate, in the background.
 *
 * Updates: the GitHub contents API lists every file of a category with its git
 * blob sha — one request per category per start. A file is downloaded only when
 * it is missing or its sha changed; the downloaded bytes are checked against
 * that sha. When the API is unreachable (offline, rate limit) nothing already
 * here is touched and only missing files are fetched. A clip that is not here
 * (yet) still works: loadSoundExample falls back to GitHub.
 *
 * Not /userdata/audio: initAudioFolder() empties that folder on every start.
 */
interface Manifest {
    files: Record<string, { sha: string; mp3: boolean }>;
}

export function soundExampleDir(): string {
    return process.env.HE_SOUND_EXAMPLES_DIR?.trim() || `${dirname(audioDir())}/sound-examples`;
}

/** Git blob sha1 of a file's content — what the GitHub contents API reports. */
export function gitBlobSha(data: Buffer): string {
    return createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
}

const API_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 30_000;

export class SoundExampleStore implements LocalClipSource {
    private manifest: Manifest = { files: {} };
    private loaded: Promise<void> | null = null;
    private syncing: Promise<SyncResult> | null = null;

    constructor(
        private readonly dir: () => string = soundExampleDir,
        private readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
        /** Pause between files so a long first sync never hogs the Homey's CPU. */
        private readonly yieldMs = 50,
    ) { }

    private flacPath(key: string): string {
        return `${this.dir()}/${soundExampleCategory(key)}/${key}.flac`;
    }

    private mp3Path(key: string): string {
        return `${this.dir()}/${soundExampleCategory(key)}/${key}.mp3`;
    }

    private load(): Promise<void> {
        this.loaded ??= (async () => {
            try {
                const raw = await fs.readFile(`${this.dir()}/manifest.json`, 'utf8');
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed.files === 'object') this.manifest = parsed;
            } catch {
                this.manifest = { files: {} };
            }
        })();
        return this.loaded;
    }

    private async saveManifest(): Promise<void> {
        const file = `${this.dir()}/manifest.json`;
        await fs.writeFile(`${file}.tmp`, JSON.stringify(this.manifest));
        await fs.rename(`${file}.tmp`, file);
    }

    async readFlac(key: string): Promise<Buffer | null> {
        await this.load();
        if (!this.manifest.files[key]) return null;
        return fs.readFile(this.flacPath(key)).catch(() => null);
    }

    async readMp3(key: string): Promise<Buffer | null> {
        await this.load();
        if (!this.manifest.files[key]?.mp3) return null;
        return fs.readFile(this.mp3Path(key)).catch(() => null);
    }

    /** Bring the local copy up to date. Never throws; runs once at a time. */
    sync(): Promise<SyncResult> {
        this.syncing ??= this.runSync()
            .catch((err): SyncResult => {
                log.error('Sound example sync failed', err);
                return { downloaded: 0, encoded: 0, removed: 0, failed: -1, checkedRemote: false };
            })
            .finally(() => { this.syncing = null; });
        return this.syncing;
    }

    private async runSync(): Promise<SyncResult> {
        await this.load();
        const started = Date.now();
        const result: SyncResult = { downloaded: 0, encoded: 0, removed: 0, failed: 0, checkedRemote: false };
        for (const category of Object.keys(SOUND_EXAMPLES) as SoundExampleCategory[]) {
            await fs.mkdir(`${this.dir()}/${category}`, { recursive: true });
        }

        const remote = await this.listRemote();
        result.checkedRemote = remote !== null;

        // Catalogue keys only: a clip dropped from the app is removed here too.
        const keys = new Set<string>(Object.values(SOUND_EXAMPLES).flat());
        for (const key of Object.keys(this.manifest.files)) {
            if (keys.has(key)) continue;
            delete this.manifest.files[key];
            result.removed++;
        }

        for (const key of keys) {
            const have = this.manifest.files[key];
            const want = remote?.get(key);
            const present = have ? await exists(this.flacPath(key)) : false;
            if (present && (!want || want === have!.sha)) continue;
            try {
                const flac = await this.download(key);
                const sha = gitBlobSha(flac);
                if (want && sha !== want) throw new Error(`content sha ${sha} does not match GitHub (${want})`);
                await fs.writeFile(this.flacPath(key), flac);
                await fs.rm(this.mp3Path(key), { force: true });
                this.manifest.files[key] = { sha, mp3: false };
                await this.saveManifest();
                result.downloaded++;
            } catch (err) {
                result.failed++;
                log.warn(`Could not sync sound example ${key}: ${String((err as Error)?.message ?? err)}`);
            }
            await pause(this.yieldMs);
        }

        // Pre-encode the Flow MP3 for every clip that has none yet.
        for (const key of keys) {
            const entry = this.manifest.files[key];
            if (!entry || entry.mp3) continue;
            try {
                const { pcm, sampleRate, channels } = await flacToPcmBuffer(await fs.readFile(this.flacPath(key)));
                if (channels !== 1) throw new Error(`expected mono, got ${channels} channels`);
                const mp3 = await pcmToMp3Buffer(resamplePcm16Mono(pcm, sampleRate, CLIP_MP3_RATE), {
                    sampleRate: CLIP_MP3_RATE, channels: 1, bitsPerSample: 16,
                });
                await fs.writeFile(this.mp3Path(key), mp3);
                entry.mp3 = true;
                await this.saveManifest();
                result.encoded++;
            } catch (err) {
                result.failed++;
                log.warn(`Could not encode sound example ${key}: ${String((err as Error)?.message ?? err)}`);
            }
            await pause(this.yieldMs);
        }

        if (result.removed) await this.saveManifest();
        log.info(`Sound examples synced in ${Date.now() - started} ms: ${result.downloaded} downloaded, `
            + `${result.encoded} encoded to MP3, ${result.removed} removed, ${result.failed} failed`
            + `${result.checkedRemote ? '' : ' (GitHub listing unavailable — only missing files fetched)'}`);
        return result;
    }

    /** key -> git blob sha for every clip on GitHub, or null when unavailable. */
    private async listRemote(): Promise<Map<string, string> | null> {
        const { owner, repo, ref, path } = SOUND_EXAMPLES_SOURCE;
        const shas = new Map<string, string>();
        try {
            for (const category of Object.keys(SOUND_EXAMPLES)) {
                const url = `https://api.github.com/repos/${owner}/${repo}/contents/${path}/${category}?ref=${encodeURIComponent(ref)}`;
                const res = await this.fetchImpl(url, {
                    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'homey-ai-voice-assistant' },
                    signal: AbortSignal.timeout(API_TIMEOUT_MS),
                });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                const entries = await res.json() as Array<{ name: string; sha: string; type: string }>;
                for (const e of entries) {
                    if (e.type === 'file' && e.name.endsWith('.flac')) shas.set(e.name.slice(0, -5), e.sha);
                }
            }
            return shas;
        } catch (err) {
            log.warn(`GitHub listing of sound examples unavailable: ${String((err as Error)?.message ?? err)}`);
            return null;
        }
    }

    private async download(key: string): Promise<Buffer> {
        const url = soundExampleUrl(key)!;
        const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
        return Buffer.from(await res.arrayBuffer());
    }
}

export interface SyncResult {
    downloaded: number;
    encoded: number;
    removed: number;
    /** Files that could not be fetched or encoded this round; -1 = the sync itself crashed. */
    failed: number;
    /** False when the GitHub listing could not be read (updates not checked). */
    checkedRemote: boolean;
}

async function exists(path: string): Promise<boolean> {
    return fs.access(path).then(() => true, () => false);
}

function pause(ms: number): Promise<void> {
    return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

export const soundExampleStore = new SoundExampleStore();
