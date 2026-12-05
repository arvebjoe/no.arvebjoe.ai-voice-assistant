import { describe, it, expect, vi } from 'vitest';

// Passthrough encoders so buffers stay byte-identical through the pipeline.
// Tagged so a test can tell which one the pipeline picked.
const encoderCalls: string[] = [];
vi.mock('../src/helpers/audio-encoders.mjs', () => ({
    pcmToFlacBuffer: async (b: any) => {
        encoderCalls.push('flac');
        return Buffer.isBuffer(b) ? b : Buffer.from(b);
    },
    pcmToMp3Buffer: async (b: any) => {
        encoderCalls.push('mp3');
        return Buffer.isBuffer(b) ? b : Buffer.from(b);
    },
}));

import { AudioOutputPipeline } from '../src/homey/audio-output-pipeline.mjs';
import { MockHomey } from './mocks/mock-homey.mjs';

const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));

function makePipeline(opts: { delayByFirstByte?: Record<number, number> } = {}) {
    encoderCalls.length = 0;
    const homey = new MockHomey();
    const built: Buffer[] = [];
    const extensions: string[] = [];
    const webServer = {
        async buildStream(audioData: any) {
            const data: Buffer = audioData.data;
            built.push(data);
            extensions.push(audioData.extension);
            const delay = opts.delayByFirstByte?.[data[0]] ?? 0;
            if (delay > 0) await tick(delay);
            const ext = audioData.extension;
            return { filename: `f.${ext}`, filepath: `/tmp/f.${ext}`, url: `http://x/${data[0]}` };
        },
    };
    const logger = { error: vi.fn() };
    const pipeline = new AudioOutputPipeline(homey as any, webServer as any, logger);

    const segments: Array<{ url: string; action: string }> = [];
    pipeline.on('segment', ({ fileInfo, action }) => segments.push({ url: fileInfo.url, action }));
    const replies: any[] = [];
    pipeline.on('reply-done', (d) => replies.push(d));

    return { pipeline, homey, built, extensions, encoderCalls, segments, replies, logger };
}

const chunk = (marker: number, len = 4) => {
    const b = Buffer.alloc(len);
    b[0] = marker;
    return b;
};

describe('AudioOutputPipeline', () => {
    describe('announce path', () => {
        it('emits the first segment as play and later ones as queued', async () => {
            const p = makePipeline();
            p.pipeline.segmenter.emit('chunk', chunk(1));
            p.pipeline.segmenter.emit('chunk', chunk(2));
            await tick(10);

            expect(p.segments).toEqual([
                { url: 'http://x/1', action: 'play' },
                { url: 'http://x/2', action: 'queued' },
            ]);
            expect(p.pipeline.isPlaying).toBe(true);
            expect(p.pipeline.queueLength).toBe(1);
        });

        it('serializes segments in emit order even when an earlier encode is slower (H-l)', async () => {
            const p = makePipeline({ delayByFirstByte: { 1: 30, 2: 0 } });
            p.pipeline.segmenter.emit('chunk', chunk(1));
            p.pipeline.segmenter.emit('chunk', chunk(2));
            await tick(80);

            expect(p.segments.map(s => s.url)).toEqual(['http://x/1', 'http://x/2']);
            expect(p.segments[0].action).toBe('play');
        });

        it('stamps playbackMs on segments (M9: 48 bytes/ms at PCM16 mono 24 kHz)', async () => {
            const p = makePipeline();
            const captured: any[] = [];
            p.pipeline.on('segment', ({ fileInfo }) => captured.push(fileInfo));
            p.pipeline.segmenter.emit('chunk', chunk(1, 4800));
            await tick(10);
            expect(captured[0].playbackMs).toBe(100);
        });

        it('announceFinished advances the queue and reports done when drained', async () => {
            const p = makePipeline();
            expect(p.pipeline.announceFinished().kind).toBe('ignore'); // nothing playing

            p.pipeline.segmenter.emit('chunk', chunk(1));
            p.pipeline.segmenter.emit('chunk', chunk(2));
            await tick(10);

            const next = p.pipeline.announceFinished();
            expect(next.kind).toBe('play');
            expect((next as any).fileInfo.url).toBe('http://x/2');
            expect(p.pipeline.isPlaying).toBe(true);

            expect(p.pipeline.announceFinished().kind).toBe('done');
            expect(p.pipeline.isPlaying).toBe(false);
            // Late acks (reopen/continue announces) are ignored after that.
            expect(p.pipeline.announceFinished().kind).toBe('ignore');
        });
    });

    describe('in-band path', () => {
        it('accumulates chunks and hands the concatenated PCM over on reply-done', async () => {
            const p = makePipeline();
            p.pipeline.beginTurn('inband');
            p.pipeline.segmenter.emit('chunk', Buffer.from([1, 2]));
            p.pipeline.segmenter.emit('chunk', Buffer.from([3, 4]));
            p.pipeline.segmenter.emit('done');
            await tick(5);

            expect(p.segments).toHaveLength(0); // nothing routed to announce
            expect(p.replies).toHaveLength(1);
            expect(p.replies[0].mode).toBe('inband');
            expect([...p.replies[0].pcm]).toEqual([1, 2, 3, 4]);
        });

        it('a stray second done cannot deliver a duplicate in-band reply', async () => {
            const p = makePipeline();
            p.pipeline.beginTurn('inband');
            p.pipeline.segmenter.emit('chunk', Buffer.from([1, 2]));
            p.pipeline.segmenter.emit('done');
            p.pipeline.segmenter.emit('done'); // stray
            await tick(5);

            expect(p.replies.map(r => r.mode)).toEqual(['inband', 'announce']);
        });

        it('cancelInband drops the buffer and reroutes to announce', async () => {
            const p = makePipeline();
            p.pipeline.beginTurn('inband');
            p.pipeline.segmenter.emit('chunk', Buffer.from([1, 2]));
            p.pipeline.cancelInband();
            p.pipeline.segmenter.emit('done');
            await tick(5);
            // Not 'silent': a segment WAS produced this turn, so the device's
            // silent-close path (which would double-end the run) stays out.
            expect(p.replies[0]).toEqual({ mode: 'announce', silent: false });
        });

        it('buildReplyFile serves the file and schedules deletion extended by playback length (M2/M9)', async () => {
            const p = makePipeline();
            const timeoutSpy = vi.spyOn(p.homey, 'setTimeout');
            const file = await p.pipeline.buildReplyFile(Buffer.alloc(4800, 5));
            expect(file.url).toBe('http://x/5');
            expect(file.playbackMs).toBe(100);
            const ttlCalls = timeoutSpy.mock.calls.filter(c => (c[1] as number) >= 30_000);
            expect(ttlCalls).toHaveLength(1);
            expect(ttlCalls[0][1]).toBe(30_100);
            timeoutSpy.mockRestore();
        });

        it('buildReplyFile resamples to the requested rate (Flow-URL path)', async () => {
            const p = makePipeline();
            // 24 kHz -> 48 kHz is an exact 2x upsample, so the PCM handed to the
            // encoder must be twice as long. Sonos will not reliably play 24 kHz.
            await p.pipeline.buildReplyFile(Buffer.alloc(4800, 5), { sampleRate: 48_000 });
            expect(p.built[0].length).toBe(9600);
        });

        it('buildReplyFile leaves PCM untouched at the native rate', async () => {
            const p = makePipeline();
            await p.pipeline.buildReplyFile(Buffer.alloc(4800, 5), { sampleRate: 24_000 });
            expect(p.built[0].length).toBe(4800);
        });

        it('buildReplyFile reports duration from the ORIGINAL pcm, not the resampled copy', async () => {
            const p = makePipeline();
            const file = await p.pipeline.buildReplyFile(Buffer.alloc(4800, 5), { sampleRate: 48_000 });
            expect(file.playbackMs).toBe(100);
        });

        it('buildReplyFile encodes FLAC by default (our own satellites)', async () => {
            const p = makePipeline();
            await p.pipeline.buildReplyFile(Buffer.alloc(4800, 5));
            expect(p.encoderCalls).toEqual(['flac']);
            expect(p.extensions).toEqual(['flac']);
        });

        it('buildReplyFile encodes MP3 when asked (Flow-URL path)', async () => {
            const p = makePipeline();
            // The URL goes to third-party players; MP3 is the format they all
            // handle, and the extension has to match or they refuse to fetch it.
            await p.pipeline.buildReplyFile(Buffer.alloc(4800, 5), { format: 'mp3' });
            expect(p.encoderCalls).toEqual(['mp3']);
            expect(p.extensions).toEqual(['mp3']);
        });

        it('buildReplyFile adds extraGraceMs to the deletion TTL (Flow round trip)', async () => {
            const p = makePipeline();
            const timeoutSpy = vi.spyOn(p.homey, 'setTimeout');
            await p.pipeline.buildReplyFile(Buffer.alloc(4800, 5), { extraGraceMs: 120_000 });
            const ttlCalls = timeoutSpy.mock.calls.filter(c => (c[1] as number) >= 30_000);
            expect(ttlCalls[0][1]).toBe(150_100);
            timeoutSpy.mockRestore();
        });
    });

    describe('abort', () => {
        it('drops queued segments and reports whether playback was active', async () => {
            const p = makePipeline();
            p.pipeline.segmenter.emit('chunk', chunk(1));
            p.pipeline.segmenter.emit('chunk', chunk(2));
            await tick(10);

            expect(p.pipeline.abort().wasActive).toBe(true);
            expect(p.pipeline.isPlaying).toBe(false);
            expect(p.pipeline.queueLength).toBe(0);
            expect(p.pipeline.abort().wasActive).toBe(false); // idempotent
        });

        it('a segment still encoding when abort hits never plays (generation guard)', async () => {
            const p = makePipeline({ delayByFirstByte: { 1: 30 } });
            p.pipeline.segmenter.emit('chunk', chunk(1)); // encode in flight
            p.pipeline.abort();
            await tick(60);
            expect(p.segments).toHaveLength(0); // stale segment dropped, not played late
        });

        it('drops accumulated in-band PCM', async () => {
            const p = makePipeline();
            p.pipeline.beginTurn('inband');
            p.pipeline.segmenter.emit('chunk', Buffer.from([1, 2]));
            p.pipeline.abort();
            p.pipeline.segmenter.emit('done');
            await tick(5);
            // Mode reset to announce; the stale PCM is gone. abort() also
            // clears the segment marker, so a stray 'done' afterwards reports
            // the turn as silent — harmless, because the device only acts on
            // that while a turn is still in flight and abort ends the turn.
            expect(p.replies[0]).toEqual({ mode: 'announce', silent: true });
        });
    });

    describe('appendAfterReply (sound examples)', () => {
        it('feeds the queued clip into the segmenter after the reply, just before the flush', async () => {
            const p = makePipeline();
            const calls: string[] = [];
            vi.spyOn(p.pipeline.segmenter, 'feed').mockImplementation(async (b: Buffer) => { calls.push(`feed:${b[0]}`); });
            vi.spyOn(p.pipeline.segmenter, 'flush').mockImplementation(() => { calls.push('flush'); });
            p.pipeline.beginTurn('announce');
            p.pipeline.feed(chunk(1));          // the model's lead-in
            p.pipeline.appendAfterReply(chunk(9)); // the clip, queued mid-reply
            p.pipeline.feed(chunk(2));
            p.pipeline.flush();
            await tick();
            expect(calls).toEqual(['feed:1', 'feed:2', 'feed:9', 'flush']);

            // Consumed: a second flush does not replay it.
            calls.length = 0;
            p.pipeline.flush();
            expect(calls).toEqual(['flush']);
        });

        it('waits for a clip that is still loading, then appends it', async () => {
            const p = makePipeline();
            const calls: string[] = [];
            vi.spyOn(p.pipeline.segmenter, 'feed').mockImplementation(async (b: Buffer) => { calls.push(`feed:${b[0]}`); });
            vi.spyOn(p.pipeline.segmenter, 'flush').mockImplementation(() => { calls.push('flush'); });
            let resolve!: (b: Buffer) => void;
            p.pipeline.appendAfterReply(new Promise<Buffer>((r) => { resolve = r; }));
            p.pipeline.feed(chunk(1));
            p.pipeline.flush();
            await tick();
            expect(calls).toEqual(['feed:1']); // reply held until the clip is there
            resolve(chunk(9));
            await tick();
            expect(calls).toEqual(['feed:1', 'feed:9', 'flush']);
        });

        it('never loses the reply: a failed or late clip is skipped', async () => {
            const saved = AudioOutputPipeline.AFTER_REPLY_WAIT_MS;
            AudioOutputPipeline.AFTER_REPLY_WAIT_MS = 20;
            try {
                const p = makePipeline();
                const calls: string[] = [];
                vi.spyOn(p.pipeline.segmenter, 'feed').mockImplementation(async (b: Buffer) => { calls.push(`feed:${b[0]}`); });
                vi.spyOn(p.pipeline.segmenter, 'flush').mockImplementation(() => { calls.push('flush'); });
                p.pipeline.appendAfterReply(Promise.reject(new Error('offline')));
                p.pipeline.appendAfterReply(new Promise<Buffer>(() => { /* never */ }));
                p.pipeline.appendAfterReply(chunk(9));
                p.pipeline.flush();
                await tick(40);
                expect(calls).toEqual(['feed:9', 'flush']);
                expect(p.logger.error).toHaveBeenCalled();
            } finally {
                AudioOutputPipeline.AFTER_REPLY_WAIT_MS = saved;
            }
        });

        it('does not flush when the turn is aborted while waiting for the clip', async () => {
            const p = makePipeline();
            const flush = vi.spyOn(p.pipeline.segmenter, 'flush').mockImplementation(() => {});
            let resolve!: (b: Buffer) => void;
            p.pipeline.appendAfterReply(new Promise<Buffer>((r) => { resolve = r; }));
            p.pipeline.flush();
            p.pipeline.abort();
            resolve(chunk(9));
            await tick();
            expect(flush).not.toHaveBeenCalled();
        });

        it('drops a queued clip on abort and on the next beginTurn', async () => {
            const p = makePipeline();
            const fed: number[] = [];
            vi.spyOn(p.pipeline.segmenter, 'feed').mockImplementation(async (b: Buffer) => { fed.push(b[0]); });
            vi.spyOn(p.pipeline.segmenter, 'flush').mockImplementation(() => {});
            p.pipeline.appendAfterReply(chunk(7));
            p.pipeline.abort();
            p.pipeline.flush();
            p.pipeline.appendAfterReply(chunk(8));
            p.pipeline.beginTurn('announce');
            p.pipeline.flush();
            await tick();
            expect(fed).toEqual([]);
        });

        it('rides the in-band path as a separate tail, not inside the reply PCM', async () => {
            const p = makePipeline();
            p.pipeline.beginTurn('inband');
            const lead = Buffer.alloc(24_000 * 2, 0x10); // 0.5 s of non-silent PCM
            const clip = Buffer.alloc(24_000 * 2, 0x20);
            p.pipeline.feed(lead);
            p.pipeline.appendAfterReply(clip);
            p.pipeline.flush();
            await tick(5);
            expect(p.replies).toHaveLength(1);
            const { pcm, tail } = p.replies[0];
            expect(pcm.includes(0x20)).toBe(false);
            expect(tail).toEqual([clip]);
        });

        it('builds an MP3 reply from the encoded lead-in plus the clip\'s cached MP3', async () => {
            const p = makePipeline();
            const lead = Buffer.alloc(480, 0x10);
            const clip = Buffer.alloc(960, 0x20);
            const first = await p.pipeline.buildReplyFile(lead, { format: 'mp3', sampleRate: 24_000, tail: [clip] });
            // Passthrough encoders: the file is the lead-in then the clip, in order.
            expect(p.built[0]).toEqual(Buffer.concat([lead, clip]));
            expect(first.playbackMs).toBe(Math.round((480 + 960) / 48));
            expect(p.encoderCalls).toEqual(['mp3', 'mp3']);

            // Same clip again: only the lead-in is encoded.
            await p.pipeline.buildReplyFile(lead, { format: 'mp3', sampleRate: 24_000, tail: [clip] });
            expect(p.encoderCalls).toEqual(['mp3', 'mp3', 'mp3']);
        });

        it('splices the tail into the PCM for FLAC (FLAC streams do not concatenate)', async () => {
            const p = makePipeline();
            const lead = Buffer.alloc(480, 0x10);
            const clip = Buffer.alloc(960, 0x20);
            await p.pipeline.buildReplyFile(lead, { tail: [clip] });
            expect(p.encoderCalls).toEqual(['flac']);
            expect(p.built[0]).toEqual(Buffer.concat([lead, clip]));
        });
    });
});
