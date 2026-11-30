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

No cloud endpoint, credentials, region, confirmed price, conversion, upload
queue or transcription service is configured. Automatic upload is off, and the
current UI sends no recording or review text to a cloud transcription service.
The experimental `MaiTranscriptionBoundary` is not wired to the UI; its tests use
an injected synthetic adapter. Consent in that boundary is in memory only, not a
production consent or durable queue. No OneNote, Dynamics or other external
save/share action is implemented by this flow.

The target is mono MP3 at 64 kbps. Native MP3 support is not assumed; the
tested Edge environment recorded WebM/Opus instead. There is no MP3 converter,
and WebM/Opus recordings are not relabeled or sent as MP3. Before any real
upload, a deployment needs a locally verified converter or encoder, an approved
Speech resource and authentication, a disclosed destination/region, retention
and price, explicit revocable consent, a durable offline queue, and verified
retry/idempotency and input limits. The selected MAI-specific diarization
duration limit has not been established. Do not silently split recordings or
assume speaker labels match across separate requests.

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
