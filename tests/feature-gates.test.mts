import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ToolManager } from '../src/llm/tool-manager.mjs';
import { computeFeatureCosts } from '../src/settings/feature-costs.mjs';
import { MockHomey } from './mocks/mock-homey.mjs';
import { MockDeviceManager } from './mocks/mock-device-manager.mjs';
import { MockGeoHelper } from './mocks/mock-geo-helper.mjs';
import { MockWeatherHelper } from './mocks/mock-weather-helper.mjs';
import { settingsManager } from '../src/settings/settings-manager.mjs';

let mockHomey: MockHomey;
let mockDeviceManager: MockDeviceManager;
let mockGeoHelper: MockGeoHelper;
let mockWeatherHelper: MockWeatherHelper;

function makeToolManager(withTimers = false): ToolManager {
    const timerManager = withTimers ? ({} as any) : undefined;
    return new ToolManager(mockHomey, 'Office', mockDeviceManager as any, mockGeoHelper as any, mockWeatherHelper as any, timerManager);
}

function toolNames(tm: ToolManager): string[] {
    return tm.getToolDefinitions().map((d) => d.name);
}

beforeEach(async () => {
    settingsManager.reset();
    mockHomey = new MockHomey();
    mockDeviceManager = new MockDeviceManager();
    mockGeoHelper = new MockGeoHelper();
    mockWeatherHelper = new MockWeatherHelper();
    await mockDeviceManager.init();
    await mockDeviceManager.fetchData();
    await mockGeoHelper.init();
    await mockWeatherHelper.init();
    settingsManager.init(mockHomey);
});

describe('feature gates (weather / web search / timers)', () => {
    it('defaults: weather + web search on, timer tools follow the TimerManager', () => {
        const tm = makeToolManager(true);
        const names = toolNames(tm);
        expect(names).toContain('get_current_weather');
        expect(names).toContain('web_search');
        expect(names).toContain('set_timer');
        expect(tm.isWeatherActive()).toBe(true);
        expect(tm.isWebSearchActive()).toBe(true);
        expect(tm.areTimerToolsActive()).toBe(true);
    });

    it('weather_enabled=false removes all five weather tools', () => {
        mockHomey.setMockSetting('weather_enabled', false);
        settingsManager.refreshGlobals();
        const tm = makeToolManager();
        const names = toolNames(tm);
        for (const n of ['get_current_weather', 'get_weather_forecast', 'will_it_rain', 'get_weather_summary', 'get_outside_illumination']) {
            expect(names).not.toContain(n);
        }
        expect(tm.isWeatherActive()).toBe(false);
    });

    it('web_search_provider=disabled removes the web_search tool entirely', () => {
        mockHomey.setMockSetting('web_search_provider', 'disabled');
        settingsManager.refreshGlobals();
        const tm = makeToolManager();
        expect(toolNames(tm)).not.toContain('web_search');
        expect(tm.isWebSearchActive()).toBe(false);
    });

    it('timers_enabled=false removes the timer tools even with a TimerManager', () => {
        mockHomey.setMockSetting('timers_enabled', false);
        settingsManager.refreshGlobals();
        const tm = makeToolManager(true);
        for (const n of ['set_timer', 'cancel_timer', 'get_timer']) {
            expect(toolNames(tm)).not.toContain(n);
        }
        expect(tm.areTimerToolsActive()).toBe(false);
    });

    it('refresh methods reconcile with changed settings and report the flip', () => {
        const tm = makeToolManager(true);
        mockHomey.setMockSetting('weather_enabled', 'false');
        mockHomey.setMockSetting('web_search_provider', 'disabled');
        mockHomey.setMockSetting('timers_enabled', 'false');
        settingsManager.refreshGlobals();

        expect(tm.refreshWeatherTools()).toBe(false);
        expect(tm.refreshWebSearchTools()).toBe(false);
        expect(tm.refreshTimerTools()).toBe(false);
        const names = toolNames(tm);
        expect(names).not.toContain('get_current_weather');
        expect(names).not.toContain('web_search');
        expect(names).not.toContain('set_timer');

        mockHomey.setMockSetting('weather_enabled', 'true');
        settingsManager.refreshGlobals();
        expect(tm.refreshWeatherTools()).toBe(true);
        expect(toolNames(tm)).toContain('get_current_weather');
    });

    it('exposes no recording-playback tool, even with debug_audio_enabled on', () => {
        // "What did I just say?" is a Debug-page-only feature: asking by voice
        // used to just get the question itself played back, so the tool is gone.
        mockHomey.setMockSetting('debug_audio_enabled', true);
        settingsManager.refreshGlobals();
        const tm = makeToolManager();
        expect(toolNames(tm)).not.toContain('play_voice_recording');
        tm.registerAllToolsForMeasurement();
        expect(toolNames(tm)).not.toContain('play_voice_recording');
    });

    it('registerAllToolsForMeasurement registers every optional feature regardless of settings', () => {
        mockHomey.setMockSetting('weather_enabled', false);
        mockHomey.setMockSetting('web_search_provider', 'disabled');
        settingsManager.refreshGlobals();
        const tm = makeToolManager();
        tm.registerAllToolsForMeasurement();
        const names = toolNames(tm);
        for (const feature of Object.values(ToolManager.FEATURE_TOOLS)) {
            for (const n of feature) expect(names).toContain(n);
        }
    });
});

describe('computeFeatureCosts', () => {
    const services = () => ({
        homey: mockHomey,
        deviceManager: mockDeviceManager,
        geoHelper: mockGeoHelper,
        weatherHelper: mockWeatherHelper,
    });

    it('returns all seven features with plausible, code-derived token counts', async () => {
        const report = await computeFeatureCosts(services(), 'en', 'English');
        expect(report.features.map((f) => f.id)).toEqual(['smart', 'weather', 'timers', 'shopping', 'music', 'websearch', 'sounds']);
        const byId = Object.fromEntries(report.features.map((f) => [f.id, f]));

        // Base: prompt + core tools, both nonzero and the biggest single block.
        expect(byId.smart.instructions).toBeGreaterThan(500);
        expect(byId.smart.tools).toBeGreaterThan(500);
        // Weather/web search have no instruction block, only tools.
        expect(byId.weather.instructions).toBe(0);
        expect(byId.weather.tools).toBeGreaterThan(100);
        expect(byId.websearch.instructions).toBe(0);
        expect(byId.websearch.tools).toBeGreaterThan(50);
        // Timers/shopping/music carry both.
        for (const id of ['timers', 'shopping', 'music'] as const) {
            expect(byId[id].instructions).toBeGreaterThan(50);
            expect(byId[id].tools).toBeGreaterThan(100);
            expect(byId[id].total).toBe(byId[id].instructions + byId[id].tools);
        }
    });

    it('prices non-Latin languages higher for instructions but not tools', async () => {
        const en = await computeFeatureCosts(services(), 'en', 'English');
        const ru = await computeFeatureCosts(services(), 'ru', 'Russian');
        const enSmart = en.features.find((f) => f.id === 'smart')!;
        const ruSmart = ru.features.find((f) => f.id === 'smart')!;
        expect(ru.charsPerToken).toBeLessThan(en.charsPerToken);
        // Tool JSON is identical (not translated).
        expect(ruSmart.tools).toBe(enSmart.tools);
    });

    it('measures features even when their settings are off', async () => {
        mockHomey.setMockSetting('weather_enabled', false);
        mockHomey.setMockSetting('bring_enabled', false);
        settingsManager.refreshGlobals();
        const report = await computeFeatureCosts(services(), 'en', 'English');
        const byId = Object.fromEntries(report.features.map((f) => [f.id, f]));
        expect(byId.weather.tools).toBeGreaterThan(100);
        expect(byId.shopping.tools).toBeGreaterThan(100);
    });
});

describe('play_sound_example', () => {
    const run = (tm: ToolManager, args: any) => (tm.getToolHandlers() as any).play_sound_example(args);

    it('is on by default and removed by sound_examples_enabled=false', () => {
        expect(toolNames(makeToolManager())).toContain('play_sound_example');
        mockHomey.setMockSetting('sound_examples_enabled', false);
        settingsManager.refreshGlobals();
        const tm = makeToolManager();
        expect(toolNames(tm)).not.toContain('play_sound_example');
        expect(tm.areSoundExamplesActive()).toBe(false);
    });

    it('sends the catalogue as an enum', () => {
        const def = makeToolManager().getToolDefinitions().find((d) => d.name === 'play_sound_example')!;
        expect(def.parameters.properties.sound.enum).toContain('cow');
        expect(def.parameters.properties.sound.enum).toContain('xylophone');
    });

    it('hands the normalized key to the device player without waiting for the load', async () => {
        const tm = makeToolManager();
        const player = vi.fn();
        tm.setSoundExamplePlayer(player);
        const result = await run(tm, { sound: 'Cows' });
        expect(player).toHaveBeenCalledWith('cow');
        expect(result).toMatchObject({ ok: true, sound: 'cow', category: 'animals' });
    });

    it('settles the turn with the lead-in (execute -> finalReply), but not when it fails', async () => {
        const tm = makeToolManager();
        tm.setSoundExamplePlayer(() => {});
        expect(await tm.execute('play_sound_example', { sound: 'cow', lead_in: ' Zo klinkt een koe: ' }))
            .toMatchObject({ failed: false, finalReply: 'Zo klinkt een koe:' });
        const unknown = await tm.execute('play_sound_example', { sound: 'unicorn', lead_in: 'Zo klinkt een eenhoorn:' });
        expect(unknown.finalReply).toBeUndefined();
        expect(unknown.output).toMatchObject({ ok: false });
    });

    it('requires asked + lead_in, so models put both in the call', () => {
        const def = makeToolManager().getToolDefinitions().find((d) => d.name === 'play_sound_example')!;
        expect(def.parameters.required).toEqual(['asked', 'sound', 'lead_in']);
    });

    it('refuses a stand-in (dinosaur -> dolphin) instead of playing it', async () => {
        const tm = makeToolManager();
        const player = vi.fn();
        tm.setSoundExamplePlayer(player);
        const r = await tm.execute('play_sound_example', { asked: 'dinosaur', sound: 'dolphin', lead_in: 'Een dinosaurus:' });
        expect(r.output).toMatchObject({ ok: false, error: { code: 'NO_RECORDING' } });
        expect(r.finalReply).toBeUndefined(); // the model gets a round to say so
        expect(player).not.toHaveBeenCalled();
        const ok = await tm.execute('play_sound_example', { asked: 'calf', sound: 'cow', lead_in: 'Zo klinkt een kalf:' });
        expect(ok.finalReply).toBe('Zo klinkt een kalf:');
    });

    it('localTimeContext formats the Homey time to the minute', () => {
        const s = makeToolManager().localTimeContext(new Date('2026-12-05T09:07:00Z'));
        expect(s).toMatch(/2026/);
        expect(s).not.toMatch(/:\d\d:\d\d/); // no seconds
    });

    it('fails softly: unknown sound, no player, or a load error', async () => {
        const tm = makeToolManager();
        expect(await run(tm, { sound: 'cow' })).toMatchObject({ ok: false, error: { code: 'NOT_SUPPORTED' } });
        tm.setSoundExamplePlayer(() => { throw new Error('no audio output'); });
        expect(await run(tm, { sound: 'unicorn' })).toMatchObject({ ok: false, error: { code: 'UNKNOWN_SOUND' } });
        expect(await run(tm, { sound: 'cow' })).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } });
    });
});
