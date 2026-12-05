# Feedback sounds

Short pre-recorded FLAC clips the app plays on the satellite speaker to give the
user audible feedback when there is no spoken reply to give — mainly error
conditions. They are served straight from this folder on GitHub (raw `main`
URLs), mapped in [`src/helpers/sound-urls.mjs`](../src/helpers/sound-urls.mts).

Keep them **provider-agnostic** — the app supports OpenAI, Gemini, Mistral and a
local pipeline, so no clip should name a specific vendor.

**FLAC is the format to record in.** The satellites fetch these URLs themselves,
and ESPHome compiles in only the decoders its `format:` option asks for — these
firmwares are built for FLAC. A device that routes its reply audio to a Flow has
no speaker of its own, so there the app converts the clip to MP3 itself
(`src/helpers/feedback-sounds.mts`, using the same encoder as reply audio) and
serves it from Homey. Nothing here needs a second file per clip.

| File | Played when |
| --- | --- |
| `wake_word_triggered.flac` | The wake word was detected (start-of-turn chime). |
| `device_connected.flac` | The satellite connected for the first time after successful pairing. |
| `api_key_missing.flac` | The user woke the device but no API key is configured for the selected engine. |
| `agent_not_connected.flac` | The user woke the device but the voice service isn't reachable (network / service down). |
| `error.flac` | Something failed mid-turn (agent error, connection dropped) so the reply will never arrive. |
| `voice_assistant_in_use.flac` | Another API client — in practice Home Assistant — owns the satellite's voice assistant, so it will never hear Homey. **Played through the media player entity, not the announce path** (`esp.playMediaUrl`): the announce path is precisely what a device in this state discards. |

## Placeholders — need real recordings

`device_connected.flac`, `api_key_missing.flac`, `error.flac` and
`voice_assistant_in_use.flac` are currently **copies of
`wake_word_triggered.flac`** so the wiring works end-to-end. Re-record them with
the actual spoken messages before the store release, e.g.:

- `device_connected.flac` — *"I'm connected to Homey and ready to go."*
- `api_key_missing.flac` — *"No API key is set. Please add one in the app settings."*
- `error.flac` — *"Sorry, something went wrong. Please try again."*
- `voice_assistant_in_use.flac` — *"Error. This device is already connected to
  Home Assistant. Check the Homey app for details."*

Naming Home Assistant in that last one does not break the provider-agnostic rule
above: that rule is about the AI engines (OpenAI, Gemini, Mistral, local), and
here Home Assistant is the subject of the message and the thing the user has to
go and change.

**The clips are served from `main`.** `SOUND_BASE` points at
`raw/refs/heads/main/.sounds`, so a clip added on a branch 404s on the device
until that branch lands on `main`.

Any new feedback clip should be added here, wired into `sound-urls.mts`, and
listed in the table above.

## Sound examples (`examples/`)

`examples/animals/<key>.flac` and `examples/instruments/<key>.flac` are the
recordings behind the `play_sound_example` tool (*"what sound does a cow
make?"*, *"what does a cello sound like?"*). The catalogue, and with it the
tool's enum, is `SOUND_EXAMPLES` in
[`src/helpers/sound-examples.mts`](../src/helpers/sound-examples.mts). A key
there must have a file here, and the other way round.

- **Format:** 24 kHz mono FLAC, the reply pipeline's own format. The clip follows
  the reply on every route: spliced into the PCM for announce and our own in-band
  FLAC, and appended as a pre-made MP3 (MP3 frames concatenate) for a Flow URL.
- **On the Homey:** `src/helpers/sound-example-store.mts` copies every clip into
  `/userdata/sound-examples` at app start and pre-encodes its 48 kHz MP3. Updates
  come from the GitHub contents API: a file is downloaded again only when its git
  blob sha changed, and the download is checked against that sha. Replacing a clip
  here therefore reaches every install on its next app start; nothing else to do.
- **Shape:** 250 ms of leading silence (a breath after the spoken lead-in), then
  at most ~5 s of the loudest part of the source. RMS-normalized to about
  −18 dBFS with a −1 dBFS peak cap, 20 ms fade-in and 300 ms fade-out.
- **Sources:** Wikimedia Commons only, and only CC0, public domain, CC BY or
  CC BY-SA. Every file is credited in [`examples/CREDITS.md`](examples/CREDITS.md).
  When you replace a clip, update its line there too.
