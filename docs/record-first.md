# Record-first audio

The local recorder is separate from the existing live-transcription flow. It
does not require sign-in, a model, or a cloud provider after the page is loaded.
Recordings and review text are stored in the browser's
`SilentNotetakerRecordings` IndexedDB database, not in the existing meeting
database. The two recording modes cannot run concurrently in this tab.

## Local flow

1. Select **Record audio** and grant microphone permission. The recorder requests
   mono input and asks for native MP3 at 64 kbps when the browser supports it.
   Otherwise it tries browser-supported Opus or AAC/container formats, then the
   browser default. The recorded MIME type and reported bitrate are displayed;
   the request does not guarantee the encoded bitrate or channel count.
2. Select **Stop recording**. Chunks are saved incrementally where IndexedDB and
   MediaRecorder are available. On a storage or capture error the microphone is
   stopped and the item is marked incomplete when possible. A page interruption
   can leave an item marked “recording or interrupted”; previously committed
   chunks can be downloaded, but an unfinished container may not play.
3. Open **My recordings** to play, download or delete audio. The download uses
   an extension matching the browser-reported format. Review transcript and
   notes locally, explicitly confirm a mapping such as `Speaker 1` to a name,
   preview the mapped transcript and download reviewed text. A mapping applies
   only to that recording and only to exact speaker labels; names are not
   inferred. Deleting the item removes its local audio and review, not copies
   already downloaded elsewhere.

Browser storage is not application-encrypted and may be evicted, cleared, or
unavailable in private browsing. Export important recordings. Background
recording, interruption recovery, playback and codec support vary by browser and
device. A page and its scripts must already be available; cold offline loading
is not established. The existing live mode and any separately enabled bridge
remain independent.

## MAI-Transcribe-2 target — not configured

No cloud endpoint, credentials, region, confirmed price or transcription
service is configured. Automatic upload is off, and the current UI sends no
recording or review text to a cloud transcription service. The experimental
`MaiTranscriptionBoundary` and `DurableTranscriptionQueue` are not wired to the
UI; their tests use an injected synthetic adapter. The queue persists consent
and local job intent, but has no dispatcher and never sends audio. No OneNote,
Dynamics or other external save/share action is implemented by this flow.

The target is mono MP3 at 64 kbps. Native MP3 support is not assumed; the
tested Edge environment recorded WebM/Opus instead. Browser-side MP3 conversion
is not implemented; WebM/Opus recordings are not relabeled or sent as MP3.
An optional separate desktop helper is described below. Before any real
upload, a deployment needs a suitable conversion workflow, an approved
Speech resource and authentication, a disclosed destination/region, retention
and price, a user-facing revocable consent flow, an integrated queue dispatcher
and recovery, and verified retry/idempotency and input limits. The selected MAI-specific diarization
duration limit has not been established. Do not silently split recordings or
assume speaker labels match across separate requests.

## Optional desktop MP3 conversion

After downloading a completed WebM recording, an operator with Python and a
trusted local FFmpeg build containing `libmp3lame` can create a **new** file:

```powershell
python scripts\convert-recording.py "recording.webm" "recording.mp3"
```

The helper runs the locally installed `ffmpeg`, restricts FFmpeg protocols to
local files/pipes, requests mono constant 64 kbps MP3, checks every output frame
and decodes the result before publishing it. It refuses to overwrite an existing
destination and leaves the original unchanged. It requires a filesystem that
supports creating a hard link in the output directory; conversion errors are
reported and the original remains available. Use a private, trusted directory.
The helper does not upload data and is not integrated into the browser or a
mobile background workflow. It cannot guarantee that an already interrupted
source contains all of the original audio.

FFmpeg is not bundled or installed by this repository. Operators must supply and
assess their own trusted build and its licenses. Browser-ready encoder candidates
previously investigated use LGPL-licensed [LAME](https://lame.sourceforge.io/license.txt)
or [Shine](https://github.com/toots/shine/blob/main/COPYING) despite some MIT
wrapper labels. For example, the
[wasm-media-encoders source](https://github.com/arseneyr/wasm-media-encoders/blob/master/.gitmodules)
includes LAME as a submodule. Distributing an encoder requires a licensing
decision and appropriate compliance review.

On headless Windows Edge 158, both `MediaRecorder.isTypeSupported("audio/mpeg")`
and `MediaRecorder.isTypeSupported("audio/mp3")` returned false. WebCodecs
`AudioEncoder.isConfigSupported` also returned false for MP3 with one channel,
64 kbps and either 44.1 or 48 kHz. This is a capability probe, not an Android,
iOS or all-version support claim.

A possible non-LGPL candidate is
[`rusty_mp3` 1.2.2](https://docs.rs/crate/rusty_mp3/1.2.2), whose published
manifest declares Apache-2.0 and has no runtime dependencies. Its package
includes the Apache license; no separate NOTICE file appears in its published
file listing. The project is active but this encoder is recent. No public
GitHub security advisory was listed for the repository when checked; this is
not proof that the code is secure.

The exact 1.2.2 source reveals a blocker for the straightforward browser path:
at 44.1 or 48 kHz, mono 64 kbps CBR enables its MPEG-1 reservoir by default
and [banks encoded frames until finalization](https://github.com/Remade-With-Rust/remade_ffmpeg_rs/blob/f8f76ebd608e922faa7b24bd3dabec6ed5a302f4/crates/rusty_mp3/src/lib.rs#L1414-L1434),
with [frames accumulated in a vector](https://github.com/Remade-With-Rust/remade_ffmpeg_rs/blob/f8f76ebd608e922faa7b24bd3dabec6ed5a302f4/crates/rusty_mp3/src/encode/mod.rs#L318-L337).
The reservoir override is an environment variable, not a supported encoder
configuration option for browser use. The resulting memory grows with meeting
duration, contrary to the bounded-memory requirement. An MPEG-2 sample rate
or lower-level frame API could avoid this specific path, but would need safe
resampling or custom framing, respectively, and independent validation.
Existing WebM recordings also need a bounded-memory browser decoding pipeline.
No browser encoder is bundled; its output and distribution compliance have
not been independently validated. The optional desktop helper remains available.

Microsoft documents [MAI-Transcribe-2](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/mai-transcribe)
through Speech fast transcription using `enhancedMode.enabled=true`,
`enhancedMode.model=MAI-Transcribe-2`, and optional speaker diarization. It lists
WAV, MP3 and FLAC inputs. The
[2025-10-15 REST reference](https://learn.microsoft.com/en-us/rest/api/speechtotext/transcriptions/transcribe?view=rest-speechtotext-2025-10-15)
states audio must be shorter than two hours and smaller than 250 MB; a
[general fast-transcription guide](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/fast-transcription-create)
lists larger limits. Use the stricter endpoint-specific limits until the
selected deployment is verified. The model page says diarization has a shorter
limit but does not state its value in the rendered documentation.

Microsoft's [Speech privacy documentation](https://learn.microsoft.com/en-us/azure/foundry/responsible-ai/speech-service/speech-to-text/data-privacy-security)
states that fast transcription does not retain audio or output after the
response and processes in the resource's region or data zone. Diarization uses
temporary speaker characteristics and provides anonymous labels, not verified
identities or cross-file identity tracking. Confirm applicable permissions,
terms, region and organizational policy before enabling any service.
