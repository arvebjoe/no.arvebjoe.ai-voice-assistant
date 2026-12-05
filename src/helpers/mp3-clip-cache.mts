import { pcmToMp3Buffer } from './audio-encoders.mjs';
import { resamplePcm16Mono } from './wav.mjs';

/**
 * MP3 encodings of recurring clips (the sound examples), keyed on the clip's
 * PCM Buffer itself.
 *
 * A Flow-URL reply is one MP3 file, and re-encoding a 6 s clip on every "what
 * does a violin sound like?" was most of the 2-3 s between the model's answer
 * and the URL on a Homey (2026-12-05). The encoder emits bare CBR frames — no
 * Xing/LAME or ID3 header — so an MP3 of the spoken lead-in and a cached MP3 of
 * the clip, made with the same rate/bitrate/channels, can simply be appended.
 *
 * WeakMap: the entry lives exactly as long as the clip's PCM, i.e. as long as
 * sound-examples.mts keeps the clip in its own small cache.
 */
const cache = new WeakMap<Buffer, Map<number, Promise<Buffer>>>();

/**
 * The rate clip MP3s are made at: the Flow-URL reply rate (FLOW_URL_SAMPLE_RATE
 * in voice-assistant-device.mts). The start-up sync pre-encodes at this rate.
 */
export const CLIP_MP3_RATE = 48_000;

/** Register an MP3 made elsewhere (the synced copy on disk) for this PCM. */
export function seedClipMp3(pcm: Buffer, outRate: number, mp3: Buffer): void {
    let byRate = cache.get(pcm);
    if (!byRate) {
        byRate = new Map();
        cache.set(pcm, byRate);
    }
    if (!byRate.has(outRate)) byRate.set(outRate, Promise.resolve(mp3));
}

/** Encode `pcm` (PCM16 mono at `inRate`) to MP3 at `outRate`, cached per Buffer. */
export function clipMp3(pcm: Buffer, inRate: number, outRate: number): Promise<Buffer> {
    let byRate = cache.get(pcm);
    if (!byRate) {
        byRate = new Map();
        cache.set(pcm, byRate);
    }
    let pending = byRate.get(outRate);
    if (!pending) {
        pending = pcmToMp3Buffer(resamplePcm16Mono(pcm, inRate, outRate), {
            sampleRate: outRate, channels: 1, bitsPerSample: 16,
        });
        pending.catch(() => byRate!.delete(outRate));
        byRate.set(outRate, pending);
    }
    return pending;
}
