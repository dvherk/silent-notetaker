import { validateSpeakerName } from './speaker-review.js';

const DB_NAME = 'SilentNotetakerRecordings';
const DB_VERSION = 2;

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed'));
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error || new Error('IndexedDB transaction aborted'));
  });
}

export class RecordingStore {
  constructor({ indexedDB: database = globalThis.indexedDB } = {}) {
    this.indexedDB = database;
    this._opening = null;
  }

  open() {
    if (this._opening) return this._opening;
    if (!this.indexedDB) return Promise.reject(new Error('Local recording storage is unavailable'));
    this._opening = new Promise((resolve, reject) => {
      const request = this.indexedDB.open(DB_NAME, DB_VERSION);
      let blocked = false;
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('recordings')) {
          db.createObjectStore('recordings', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('chunks')) {
          const chunks = db.createObjectStore('chunks', { keyPath: ['recordingId', 'sequence'] });
          chunks.createIndex('recordingId', 'recordingId');
        }
        if (!db.objectStoreNames.contains('cloudConsent')) {
          db.createObjectStore('cloudConsent', { keyPath: 'providerId' });
        }
        if (!db.objectStoreNames.contains('cloudJobs')) {
          const jobs = db.createObjectStore('cloudJobs', { keyPath: ['recordingId', 'providerId'] });
          jobs.createIndex('recordingId', 'recordingId');
          jobs.createIndex('providerId', 'providerId');
        }
      };
      request.onerror = () => reject(request.error || new Error('Could not open recording storage'));
      request.onblocked = () => {
        blocked = true;
        reject(new Error('Recording storage is blocked by another browser tab'));
      };
      request.onsuccess = () => {
        const db = request.result;
        if (blocked) { db.close(); return; }
        db.onversionchange = () => { db.close(); this._opening = null; };
        db.onclose = () => { this._opening = null; };
        resolve(db);
      };
    }).catch(error => {
      this._opening = null;
      throw error;
    });
    return this._opening;
  }

  async create(recording) {
    const db = await this.open();
    const tx = db.transaction('recordings', 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore('recordings').add(recording);
    await done;
  }

  async append(id, sequence, blob, mimeType) {
    const db = await this.open();
    const tx = db.transaction(['recordings', 'chunks'], 'readwrite');
    const done = transactionDone(tx);
    const records = tx.objectStore('recordings');
    const lookup = records.get(id);
    lookup.onsuccess = () => {
      const record = lookup.result;
      if (!record || record.status !== 'recording' || record.chunkCount !== sequence) {
        tx.abort();
        return;
      }
      tx.objectStore('chunks').add({ recordingId: id, sequence, blob });
      records.put({
        ...record,
        chunkCount: sequence + 1,
        bytes: record.bytes + blob.size,
        mimeType: mimeType || record.mimeType,
        updatedAt: Date.now(),
      });
    };
    await done;
  }

  async finish(id, { status, endedAt, durationMs, error }) {
    if (status !== 'complete' && status !== 'incomplete') {
      throw new Error('Invalid recording completion status');
    }
    const db = await this.open();
    const tx = db.transaction('recordings', 'readwrite');
    const done = transactionDone(tx);
    const records = tx.objectStore('recordings');
    const lookup = records.get(id);
    lookup.onsuccess = () => {
      const record = lookup.result;
      if (!record || record.status !== 'recording') {
        tx.abort();
        return;
      }
      records.put({ ...record, status, endedAt, durationMs, error: error || null, updatedAt: Date.now() });
    };
    await done;
  }

  async list() {
    const db = await this.open();
    const tx = db.transaction('recordings', 'readonly');
    const done = transactionDone(tx);
    const [result] = await Promise.all([requestResult(tx.objectStore('recordings').getAll()), done]);
    return result.sort((a, b) => b.startedAt - a.startedAt);
  }

  async get(id) {
    const db = await this.open();
    const tx = db.transaction('recordings', 'readonly');
    const done = transactionDone(tx);
    const [record] = await Promise.all([requestResult(tx.objectStore('recordings').get(id)), done]);
    if (!record) throw new Error('Recording not found');
    return record;
  }

  async saveReview(id, { transcript, notes }) {
    if (typeof transcript !== 'string' || typeof notes !== 'string') {
      throw new TypeError('Transcript and notes must be text');
    }
    const db = await this.open();
    const tx = db.transaction('recordings', 'readwrite');
    const done = transactionDone(tx);
    const records = tx.objectStore('recordings');
    const lookup = records.get(id);
    lookup.onsuccess = () => {
      const record = lookup.result;
      if (!record) { tx.abort(); return; }
      records.put({
        ...record, review: { ...record.review, transcript, notes }, updatedAt: Date.now(),
      });
    };
    await done;
  }

  async setSpeakerName(id, label, name) {
    const valid = validateSpeakerName(label, name);
    await this._updateSpeakerName(id, valid.label, valid.name);
  }

  async removeSpeakerName(id, label) {
    validateSpeakerName(label, 'placeholder');
    await this._updateSpeakerName(id, label, null);
  }

  async _updateSpeakerName(id, label, name) {
    const db = await this.open();
    const tx = db.transaction('recordings', 'readwrite');
    const done = transactionDone(tx);
    const records = tx.objectStore('recordings');
    const lookup = records.get(id);
    lookup.onsuccess = () => {
      const record = lookup.result;
      if (!record) { tx.abort(); return; }
      const names = { ...record.review?.speakerNames };
      if (name === null) delete names[label];
      else names[label] = name;
      records.put({
        ...record,
        review: { transcript: '', notes: '', ...record.review, speakerNames: names },
        updatedAt: Date.now(),
      });
    };
    await done;
  }

  async read(id) {
    const db = await this.open();
    const tx = db.transaction(['recordings', 'chunks'], 'readonly');
    const done = transactionDone(tx);
    const recordPromise = requestResult(tx.objectStore('recordings').get(id));
    const chunksPromise = requestResult(tx.objectStore('chunks').index('recordingId').getAll(id));
    const [record, chunks] = await Promise.all([recordPromise, chunksPromise, done]);
    if (!record) throw new Error('Recording not found');
    chunks.sort((a, b) => a.sequence - b.sequence);
    if (chunks.length !== record.chunkCount || chunks.some((chunk, index) => chunk.sequence !== index)) {
      throw new Error('Recording chunks are incomplete or out of order');
    }
    const blob = new Blob(chunks.map(chunk => chunk.blob), { type: record.mimeType || 'application/octet-stream' });
    if (blob.size !== record.bytes) throw new Error('Recording size does not match saved data');
    return { record, blob };
  }

  async saveCloudConsent(consent) {
    if (!consent || typeof consent.providerId !== 'string' || !consent.providerId ||
        typeof consent.disclosure !== 'string' || !consent.disclosure ||
        consent.confirmed !== true || typeof consent.automatic !== 'boolean' ||
        !Number.isFinite(consent.acceptedAt)) {
      throw new TypeError('A complete provider-specific consent record is required');
    }
    const db = await this.open();
    const tx = db.transaction(['cloudConsent', 'cloudJobs'], 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore('cloudConsent').put(consent);
    const request = tx.objectStore('cloudJobs').index('providerId').openCursor(consent.providerId);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const job = cursor.value;
      if ((job.status === 'awaiting-conversion' || job.status === 'awaiting-validation') &&
          (job.disclosure !== consent.disclosure || (job.automatic && !consent.automatic))) {
        cursor.update({ ...job, status: 'paused', reason: 'Consent changed' });
      }
      cursor.continue();
    };
    await done;
  }

  async getCloudConsent(providerId) {
    const db = await this.open();
    const tx = db.transaction('cloudConsent', 'readonly');
    const done = transactionDone(tx);
    const [consent] = await Promise.all([
      requestResult(tx.objectStore('cloudConsent').get(providerId)), done,
    ]);
    return consent || null;
  }

  async revokeCloudConsent(providerId) {
    const db = await this.open();
    const tx = db.transaction(['cloudConsent', 'cloudJobs'], 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore('cloudConsent').delete(providerId);
    const cursorRequest = tx.objectStore('cloudJobs').index('providerId').openCursor(providerId);
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) return;
      const job = cursor.value;
      if (job.status === 'awaiting-conversion' || job.status === 'awaiting-validation') {
        cursor.update({ ...job, status: 'paused', reason: 'Consent revoked' });
      }
      cursor.continue();
    };
    await done;
  }

  async queueCloudJob(recordingId, { providerId, disclosure, automatic, confirmed, resume, maxBytes, maxDurationMs }) {
    if (typeof recordingId !== 'string' || !recordingId || typeof providerId !== 'string' || !providerId ||
        typeof disclosure !== 'string' || !disclosure || typeof automatic !== 'boolean' ||
        typeof resume !== 'boolean' || ((!automatic || resume) && confirmed !== true) ||
        !Number.isFinite(maxBytes) || maxBytes <= 0 ||
        !Number.isFinite(maxDurationMs) || maxDurationMs <= 0) {
      throw new TypeError('A complete queue request is required');
    }
    const db = await this.open();
    const tx = db.transaction(['recordings', 'cloudConsent', 'cloudJobs'], 'readwrite');
    const done = transactionDone(tx);
    const recordingRequest = tx.objectStore('recordings').get(recordingId);
    const consentRequest = tx.objectStore('cloudConsent').get(providerId);
    const jobs = tx.objectStore('cloudJobs');
    const jobRequest = jobs.get([recordingId, providerId]);
    let remaining = 3;
    let failure;
    const decide = () => {
      if (--remaining) return;
      const record = recordingRequest.result;
      const consent = consentRequest.result;
      const previous = jobRequest.result;
      if (!record || record.status !== 'complete' || !Number.isFinite(record.bytes) || record.bytes <= 0 ||
          record.bytes >= maxBytes || !Number.isFinite(record.durationMs) || record.durationMs < 0 ||
          record.durationMs >= maxDurationMs) {
        failure = 'A complete recording within verified provider limits is required';
      } else if (!consent || consent.confirmed !== true || !Number.isFinite(consent.acceptedAt) ||
                 consent.disclosure !== disclosure || (automatic && !consent.automatic)) {
        failure = 'Current provider-specific consent is required';
      } else if (previous && (!resume || previous.status !== 'paused')) {
        failure = 'An existing job requires explicit review';
      }
      if (failure) { tx.abort(); return; }
      const mimeType = (record.mimeType || '').toLowerCase();
      const mp3 = mimeType.startsWith('audio/mpeg') || mimeType.startsWith('audio/mp3');
      jobs.put({
        recordingId, providerId, disclosure, automatic,
        status: mp3 ? 'awaiting-validation' : 'awaiting-conversion',
        reason: mp3 ? 'MP3 format and provider limits need validation' : 'Local MP3 conversion is not configured',
        queuedAt: Date.now(),
      });
    };
    recordingRequest.onsuccess = decide;
    consentRequest.onsuccess = decide;
    jobRequest.onsuccess = decide;
    try { await done; } catch (error) {
      if (failure) throw new Error(failure);
      throw error;
    }
  }

  async listCloudJobs() {
    const db = await this.open();
    const tx = db.transaction('cloudJobs', 'readonly');
    const done = transactionDone(tx);
    const [jobs] = await Promise.all([requestResult(tx.objectStore('cloudJobs').getAll()), done]);
    return jobs;
  }

  async remove(id) {
    const db = await this.open();
    const tx = db.transaction(['recordings', 'chunks', 'cloudJobs'], 'readwrite');
    const done = transactionDone(tx);
    const chunks = tx.objectStore('chunks').index('recordingId').openKeyCursor(id);
    chunks.onsuccess = () => {
      const cursor = chunks.result;
      if (!cursor) return;
      tx.objectStore('chunks').delete(cursor.primaryKey);
      cursor.continue();
    };
    const jobs = tx.objectStore('cloudJobs').index('recordingId').openKeyCursor(id);
    jobs.onsuccess = () => {
      const cursor = jobs.result;
      if (!cursor) return;
      tx.objectStore('cloudJobs').delete(cursor.primaryKey);
      cursor.continue();
    };
    tx.objectStore('recordings').delete(id);
    await done;
  }
}
