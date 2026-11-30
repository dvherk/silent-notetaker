import { validateSpeakerName } from './speaker-review.js';

const DB_NAME = 'SilentNotetakerRecordings';
const DB_VERSION = 1;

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

  async remove(id) {
    const db = await this.open();
    const tx = db.transaction(['recordings', 'chunks'], 'readwrite');
    const done = transactionDone(tx);
    const chunks = tx.objectStore('chunks').index('recordingId').openKeyCursor(id);
    chunks.onsuccess = () => {
      const cursor = chunks.result;
      if (!cursor) return;
      tx.objectStore('chunks').delete(cursor.primaryKey);
      cursor.continue();
    };
    tx.objectStore('recordings').delete(id);
    await done;
  }
}
