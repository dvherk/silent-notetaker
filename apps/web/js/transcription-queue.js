import { FAST_API_MAX_BYTES, FAST_API_MAX_DURATION_MS, MaiTranscriptionBoundary } from './mai-transcription.js';

// This queue persists intent only. It never schedules work or sends audio.
export class DurableTranscriptionQueue {
  constructor({ store, adapter = null } = {}) {
    if (!store) throw new Error('Recording storage is required');
    this.store = store;
    this.boundary = new MaiTranscriptionBoundary(adapter);
  }

  disclosure() { return this.boundary.disclosure(); }

  async approve({ confirmed, automatic }) {
    this.boundary.approve({ confirmed, automatic });
    const details = this.disclosure();
    try {
      await this.store.saveCloudConsent({
        providerId: details.id,
        disclosure: JSON.stringify(details),
        confirmed: true,
        automatic,
        acceptedAt: Date.now(),
      });
    } catch (error) {
      this.boundary.revoke();
      throw error;
    }
  }

  async revoke(providerId) {
    this.boundary.revoke();
    const id = providerId || this.disclosure().id;
    await this.store.revokeCloudConsent(id);
  }

  async enqueue(recordingId, { automatic = false, confirmed = false, resume = false } = {}) {
    if (typeof automatic !== 'boolean' || typeof resume !== 'boolean') {
      throw new TypeError('Queue choices must be boolean');
    }
    if ((!automatic || resume) && confirmed !== true) {
      throw new Error('Explicit confirmation is required for this queue action');
    }
    const details = this.disclosure();
    await this.store.queueCloudJob(recordingId, {
      providerId: details.id,
      disclosure: JSON.stringify(details),
      automatic,
      confirmed,
      resume,
      maxBytes: FAST_API_MAX_BYTES,
      maxDurationMs: Math.min(FAST_API_MAX_DURATION_MS, details.maxDiarizationDurationMs),
    });
  }
}
