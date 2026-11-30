const MIME_CANDIDATES = [
  'audio/mpeg',
  'audio/mp3',
  'audio/webm;codecs=opus',
  'audio/ogg;codecs=opus',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
  'audio/webm',
];
const OPUS_TARGET_BITRATE = 48_000;
const MP3_TARGET_BITRATE = 64_000;
const MAX_PENDING_BYTES = 16 * 1024 * 1024;
const STOP_TIMEOUT_MS = 15_000;

function cancelError() {
  const error = new Error('Recording start was cancelled');
  error.name = 'AbortError';
  return error;
}

function makeRecorder(MediaRecorderType, stream) {
  const supported = MIME_CANDIDATES.filter(type =>
    typeof MediaRecorderType.isTypeSupported === 'function' && MediaRecorderType.isTypeSupported(type));
  const failures = [];
  for (const mimeType of [...supported, null]) {
    try {
      const options = {
        audioBitsPerSecond: mimeType === 'audio/mpeg' || mimeType === 'audio/mp3'
          ? MP3_TARGET_BITRATE : OPUS_TARGET_BITRATE,
      };
      if (mimeType) options.mimeType = mimeType;
      return new MediaRecorderType(stream, options);
    } catch (error) {
      failures.push(error);
    }
  }
  throw new AggregateError(failures, 'This browser could not initialize an audio recorder');
}

function stopTracks(stream) {
  const errors = [];
  for (const track of stream?.getTracks() || []) {
    try { track.stop(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, 'Could not stop all microphone tracks');
}

function recordingId() {
  if (!globalThis.crypto?.getRandomValues) throw new Error('Secure recording identifiers are unavailable');
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
}

export class LocalAudioRecorder {
  constructor({ store, mediaDevices = globalThis.navigator?.mediaDevices,
    MediaRecorderType = globalThis.MediaRecorder, onChange = () => {} } = {}) {
    if (!store) throw new Error('Recording storage is required');
    this.store = store;
    this.mediaDevices = mediaDevices;
    this.MediaRecorderType = MediaRecorderType;
    this.onChange = onChange;
    this.state = 'idle';
    this._generation = 0;
  }

  get busy() { return this.state !== 'idle'; }

  _emit(message) {
    this.onChange({ state: this.state, message, id: this.id || null, bytes: this.savedBytes || 0 });
  }

  async start(title = '') {
    if (this.busy) throw new Error('A local recording is already active');
    if (!this.mediaDevices?.getUserMedia || !this.MediaRecorderType) {
      throw new Error('This browser does not support local audio recording');
    }
    this.state = 'starting';
    const generation = ++this._generation;
    this._emit('Waiting for microphone permission');
    let stream;
    let createdId;
    try {
      await this.store.open();
      if (generation !== this._generation) throw cancelError();
      stream = await this.mediaDevices.getUserMedia({ audio: { channelCount: { ideal: 1 } } });
      if (generation !== this._generation) throw cancelError();
      const recorder = makeRecorder(this.MediaRecorderType, stream);
      const id = recordingId();
      const startedAt = Date.now();
      const inputChannels = stream.getAudioTracks()[0]?.getSettings?.()?.channelCount;
      const record = {
        id,
        title: String(title).trim().slice(0, 120) || 'Untitled recording',
        status: 'recording',
        startedAt,
        updatedAt: startedAt,
        endedAt: null,
        durationMs: null,
        bytes: 0,
        chunkCount: 0,
        mimeType: recorder.mimeType || '',
        reportedBitrate: Number.isFinite(recorder.audioBitsPerSecond) ? recorder.audioBitsPerSecond : null,
        inputChannels: Number.isInteger(inputChannels) ? inputChannels : null,
        error: null,
      };
      await this.store.create(record);
      createdId = id;
      if (generation !== this._generation) throw cancelError();

      this.id = id;
      this.startedAt = startedAt;
      this.mimeType = record.mimeType;
      this.savedBytes = 0;
      this._pendingBytes = 0;
      this._sequence = 0;
      this._failure = null;
      this._storageFailed = false;
      this._writes = Promise.resolve();
      this._stream = stream;
      this._recorder = recorder;
      this._finished = false;
      this._completion = new Promise((resolve, reject) => {
        this._resolveCompletion = resolve;
        this._rejectCompletion = reject;
      });
      this._completion.catch(error => this._emit(`Could not finish recording: ${error.message || error}`));
      recorder.ondataavailable = event => this._saveChunk(event.data);
      recorder.onerror = event => this._fail(event.error || new Error('Audio recorder failed'));
      recorder.onstop = () => {
        if (this.state === 'recording') {
          this._failure ||= new Error('Audio recorder stopped unexpectedly');
          this.endedAt = Date.now();
          this.state = 'stopping';
          try { stopTracks(this._stream); } catch (error) { this._failure ||= error; }
        }
        void this._finish();
      };
      for (const track of stream.getAudioTracks()) {
        track.addEventListener('ended', () => {
          if (this.state === 'recording') this._fail(new Error('Microphone capture ended unexpectedly'));
        }, { once: true });
      }
      recorder.start(5000);
      this.state = 'recording';
      this._emit('Recording locally');
      return id;
    } catch (error) {
      const errors = [error];
      try { stopTracks(stream); } catch (cleanupError) { errors.push(cleanupError); }
      if (createdId) {
        try {
          await this.store.finish(createdId, {
            status: 'incomplete', endedAt: Date.now(), durationMs: 0, error: 'Recording did not start',
          });
        } catch (storageError) { errors.push(storageError); }
      }
      if (generation === this._generation) {
        this.state = 'idle';
        this._emit(error.message || 'Recording did not start');
      }
      if (errors.length > 1) throw new AggregateError(errors, 'Recording start and cleanup failed');
      throw error;
    }
  }

  _saveChunk(blob) {
    if (!blob?.size) return;
    if (this._storageFailed || this._finished) return;
    this._pendingBytes += blob.size;
    if (this._pendingBytes > MAX_PENDING_BYTES) {
      this._pendingBytes -= blob.size;
      this._fail(new Error('Local storage could not keep up; the final audio may be incomplete'));
      return;
    }
    const sequence = this._sequence++;
    const mimeType = this._recorder.mimeType || blob.type || this.mimeType;
    this.mimeType = mimeType;
    this._writes = this._writes.then(async () => {
      try {
        if (this._storageFailed) return;
        await this.store.append(this.id, sequence, blob, mimeType);
        this.savedBytes += blob.size;
        this._emit('Recording locally');
      } catch (error) {
        this._storageFailed = true;
        this._fail(error);
      } finally {
        this._pendingBytes -= blob.size;
      }
    });
  }

  _fail(error) {
    if (!this._failure) this._failure = error;
    this._emit(`Recording interrupted: ${error.message || error}`);
    this.stop().catch(stopError => this._emit(`Could not finish recording: ${stopError.message || stopError}`));
  }

  stop() {
    if (this.state === 'starting') {
      this._generation++;
      this.state = 'idle';
      this._emit('Microphone request cancelled');
      return Promise.resolve(null);
    }
    if (this.state === 'idle') return Promise.resolve(null);
    if (this.state === 'stopping') return this._completion;
    this.state = 'stopping';
    this.endedAt = Date.now();
    this._emit('Saving recording');
    this._stopTimer = setTimeout(() => {
      this._failure ||= new Error('Recorder did not finish in time; saved audio may be incomplete');
      void this._finish();
    }, STOP_TIMEOUT_MS);
    try {
      if (this._recorder.state !== 'inactive') this._recorder.stop();
    } catch (error) {
      this._failure ||= error;
      void this._finish();
    }
    try { stopTracks(this._stream); } catch (error) { this._failure ||= error; }
    return this._completion;
  }

  async _finish() {
    if (this._finished) return;
    this._finished = true;
    clearTimeout(this._stopTimer);
    await this._writes;
    const error = this._failure || (!this.savedBytes && new Error('No audio was saved'));
    try {
      await this.store.finish(this.id, {
        status: error ? 'incomplete' : 'complete',
        endedAt: this.endedAt || Date.now(),
        durationMs: Math.max(0, (this.endedAt || Date.now()) - this.startedAt),
        error: error ? String(error.message || error) : null,
      });
      const record = await this.store.get(this.id);
      this.state = 'idle';
      this._stream = null;
      this._recorder = null;
      this._emit(error ? `Recording incomplete: ${record.error}` : 'Recording saved locally');
      this._resolveCompletion(record);
    } catch (storageError) {
      this.state = 'idle';
      this._stream = null;
      this._recorder = null;
      this._emit(`Could not finalize recording: ${storageError.message || storageError}`);
      this._rejectCompletion(storageError);
    }
  }
}
