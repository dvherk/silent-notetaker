// No provider is configured by the application. An adapter must be supplied by
// a future deployment after its endpoint, limits, authentication and terms are reviewed.
export const FAST_API_MAX_BYTES = 250_000_000;
export const FAST_API_MAX_DURATION_MS = 2 * 60 * 60 * 1000;

function descriptor(adapter) {
  if (!adapter || typeof adapter.transcribe !== 'function' || typeof adapter.inspectAudio !== 'function') {
    throw new Error('MAI-Transcribe-2 is not configured');
  }
  const details = adapter.disclosure;
  for (const key of ['id', 'revision', 'service', 'destination', 'region', 'dataSent', 'retention', 'cost']) {
    if (typeof details?.[key] !== 'string' || !details[key].trim()) {
      throw new Error(`Cloud provider disclosure is missing ${key}`);
    }
  }
  const url = new URL(details.destination);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Cloud destination must be an HTTPS URL without embedded credentials');
  }
  if (!Number.isFinite(details.maxDiarizationDurationMs) || details.maxDiarizationDurationMs <= 0 ||
      details.maxDiarizationDurationMs > FAST_API_MAX_DURATION_MS) {
    throw new Error('A verified diarization duration limit is required');
  }
  if (details.idempotentSubmission !== true) {
    throw new Error('Provider retry and idempotency behavior must be verified');
  }
  return {
    id: details.id, revision: details.revision, service: details.service,
    destination: details.destination, region: details.region, dataSent: details.dataSent,
    retention: details.retention, cost: details.cost,
    maxDiarizationDurationMs: details.maxDiarizationDurationMs,
    idempotentSubmission: true,
  };
}

export function normalizeMaiTranscript(response) {
  if (!Array.isArray(response?.phrases)) throw new Error('MAI response did not contain transcript phrases');
  return response.phrases.map(phrase => {
    if (typeof phrase.text !== 'string' ||
        !Number.isFinite(phrase.offsetMilliseconds) || phrase.offsetMilliseconds < 0 ||
        !Number.isFinite(phrase.durationMilliseconds) || phrase.durationMilliseconds < 0 ||
        (phrase.speaker != null && (!Number.isSafeInteger(phrase.speaker) || phrase.speaker < 0))) {
      throw new Error('MAI response contained an invalid transcript phrase');
    }
    return {
      text: phrase.text,
      speaker: phrase.speaker ?? null,
      offsetMilliseconds: phrase.offsetMilliseconds,
      durationMilliseconds: phrase.durationMilliseconds,
    };
  });
}

export class MaiTranscriptionBoundary {
  constructor(adapter = null) {
    this.adapter = adapter;
    this.consent = null;
    this._active = new Set();
  }

  disclosure() { return descriptor(this.adapter); }

  approve({ confirmed, automatic }) {
    if (confirmed !== true || typeof automatic !== 'boolean') {
      throw new Error('Explicit confirmation and an automatic-upload choice are required');
    }
    this.consent = { disclosure: JSON.stringify(this.disclosure()), automatic };
  }

  revoke() {
    this.consent = null;
    for (const controller of this._active) controller.abort();
  }

  async transcribe({ record, audio, automatic = false }) {
    const details = this.disclosure();
    if (typeof automatic !== 'boolean') throw new TypeError('Automatic upload must be a boolean');
    if (!this.consent || this.consent.disclosure !== JSON.stringify(details) ||
        (automatic && !this.consent.automatic)) {
      throw new Error('Current provider-specific consent is required');
    }
    if (record?.status !== 'complete' || typeof record.id !== 'string' || !record.id ||
        !(audio instanceof Blob) || !audio.size ||
        audio.size !== record.bytes || audio.size >= FAST_API_MAX_BYTES ||
        !Number.isFinite(record.durationMs) || record.durationMs < 0 ||
        record.durationMs >= FAST_API_MAX_DURATION_MS ||
        record.durationMs >= details.maxDiarizationDurationMs) {
      throw new Error('Recording is incomplete or exceeds the verified provider limits');
    }
    const controller = new AbortController();
    this._active.add(controller);
    try {
      // Inspection must be local; no unsupported format may be uploaded or relabeled.
      const format = await this.adapter.inspectAudio(audio);
      if (controller.signal.aborted || !this.consent ||
          this.consent.disclosure !== JSON.stringify(this.disclosure())) {
        throw new Error('Cloud consent was revoked before upload');
      }
      if (format?.codec !== 'mp3' || format.channels !== 1 || format.bitrateKbps !== 64) {
        throw new Error('Mono 64 kbps MP3 is required; local conversion is not configured');
      }
      const response = await this.adapter.transcribe({
        audio, signal: controller.signal, recordingId: record.id,
        idempotencyKey: record.id,
        definition: { enhancedMode: { enabled: true, model: 'MAI-Transcribe-2' }, diarization: { enabled: true } },
      });
      if (controller.signal.aborted) {
        throw new Error('Cloud consent was revoked; the request may already have reached the provider');
      }
      return normalizeMaiTranscript(response);
    } finally {
      this._active.delete(controller);
    }
  }
}
