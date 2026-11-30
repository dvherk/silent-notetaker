import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalAudioRecorder } from '../apps/web/js/record-first.js';

class MemoryStore {
  constructor() { this.records = new Map(); this.chunks = []; }
  async open() {}
  async create(record) { this.records.set(record.id, { ...record }); }
  async append(id, sequence, blob, mimeType) {
    if (this.failAppend) throw new Error('Synthetic storage quota failure');
    const record = this.records.get(id);
    this.chunks.push({ id, sequence, blob });
    record.bytes += blob.size;
    record.chunkCount++;
    record.mimeType = mimeType;
  }
  async finish(id, value) { Object.assign(this.records.get(id), value); }
  async get(id) { return { ...this.records.get(id) }; }
}

class Track extends EventTarget {
  constructor() { super(); this.readyState = 'live'; }
  stop() { this.readyState = 'ended'; }
}

class FakeRecorder {
  static isTypeSupported(type) { return type.startsWith('audio/webm;codecs=opus'); }
  constructor(stream, options) {
    this.stream = stream;
    this.options = options;
    this.mimeType = options.mimeType || 'audio/webm';
    this.audioBitsPerSecond = options.audioBitsPerSecond;
    this.state = 'inactive';
  }
  start(interval) { this.interval = interval; this.state = 'recording'; }
  emit(blob) { this.ondataavailable({ data: blob }); }
  stop() {
    this.state = 'inactive';
    queueMicrotask(() => {
      this.emit(new Blob(['end'], { type: this.mimeType }));
      this.onstop();
    });
  }
}

function harness({ MediaRecorderType = FakeRecorder, store = new MemoryStore() } = {}) {
  const track = new Track();
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const events = [];
  const recorder = new LocalAudioRecorder({
    store,
    MediaRecorderType,
    mediaDevices: { getUserMedia: async () => stream },
    onChange: event => events.push(event),
  });
  return { recorder, store, track, stream, events };
}

test('records independent chunks locally and saves the final chunk before completing', async () => {
  const { recorder, store, track } = harness();
  const id = await recorder.start('Synthetic meeting');
  assert.equal(recorder.state, 'recording');
  assert.equal(recorder._recorder.options.mimeType, 'audio/webm;codecs=opus');
  assert.equal(recorder._recorder.options.audioBitsPerSecond, 48_000);
  assert.equal(recorder._recorder.interval, 5000);
  recorder._recorder.emit(new Blob(['first'], { type: recorder.mimeType }));
  const result = await recorder.stop();
  assert.equal(result.status, 'complete');
  assert.equal(result.bytes, 8);
  assert.equal(result.chunkCount, 2);
  assert.deepEqual(store.chunks.map(chunk => chunk.sequence), [0, 1]);
  assert.equal((await store.chunks[1].blob.text()), 'end');
  assert.equal(track.readyState, 'ended');
  assert.equal(recorder.state, 'idle');
  assert.equal(result.id, id);
});

test('falls back to a supported container when an advertised codec cannot initialize', async () => {
  class FallbackRecorder extends FakeRecorder {
    static isTypeSupported(type) { return type.startsWith('audio/webm;codecs=opus') || type === 'audio/mp4'; }
    constructor(stream, options) {
      if (options.mimeType?.includes('opus')) throw new Error('Synthetic unsupported codec');
      super(stream, options);
    }
  }
  const { recorder } = harness({ MediaRecorderType: FallbackRecorder });
  await recorder.start();
  assert.equal(recorder._recorder.mimeType, 'audio/mp4');
  assert.equal((await recorder.stop()).mimeType, 'audio/mp4');
});

test('prefers native MP3 at 64 kbps and requests a mono microphone when supported', async () => {
  class Mp3Recorder extends FakeRecorder {
    static isTypeSupported(type) { return type === 'audio/mpeg' || super.isTypeSupported(type); }
  }
  const { recorder, stream } = harness({ MediaRecorderType: Mp3Recorder });
  let constraints;
  recorder.mediaDevices = { getUserMedia: async value => { constraints = value; return stream; } };
  await recorder.start();
  assert.equal(recorder._recorder.options.mimeType, 'audio/mpeg');
  assert.equal(recorder._recorder.options.audioBitsPerSecond, 64_000);
  assert.deepEqual(constraints, { audio: { channelCount: { ideal: 1 } } });
  assert.equal((await recorder.stop()).mimeType, 'audio/mpeg');
});

test('cancelled microphone permission stops a late stream and creates no recording', async () => {
  const { recorder, store, track, stream } = harness();
  let release;
  recorder.mediaDevices = { getUserMedia: () => new Promise(resolve => { release = resolve; }) };
  const starting = recorder.start();
  while (!release) await new Promise(resolve => setImmediate(resolve));
  await recorder.stop();
  release(stream);
  await assert.rejects(starting, { name: 'AbortError' });
  assert.equal(track.readyState, 'ended');
  assert.equal(store.records.size, 0);
  assert.equal(recorder.state, 'idle');
});

test('storage failure stops the microphone and marks previously saved audio incomplete', async () => {
  const { recorder, store, track, events } = harness();
  const id = await recorder.start();
  recorder._recorder.emit(new Blob(['saved'], { type: recorder.mimeType }));
  await recorder._writes;
  store.failAppend = true;
  recorder._recorder.emit(new Blob(['lost'], { type: recorder.mimeType }));
  await recorder._writes;
  const result = await recorder._completion;
  assert.equal(result.status, 'incomplete');
  assert.equal(result.bytes, 5);
  assert.equal(result.chunkCount, 1);
  assert.match(result.error, /quota/);
  assert.equal(track.readyState, 'ended');
  assert.ok(events.some(event => /interrupted/i.test(event.message)));
  assert.equal((await store.get(id)).status, 'incomplete');
});

test('an unexpected recorder stop is reported as incomplete', async () => {
  const { recorder, track } = harness();
  await recorder.start();
  recorder._recorder.emit(new Blob(['saved'], { type: recorder.mimeType }));
  await recorder._writes;
  recorder._recorder.state = 'inactive';
  recorder._recorder.onstop();
  const result = await recorder._completion;
  assert.equal(result.status, 'incomplete');
  assert.match(result.error, /unexpectedly/);
  assert.equal(track.readyState, 'ended');
});

test('a microphone interruption still saves chunks already waiting for storage', async () => {
  const { recorder, store, track } = harness();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const append = store.append.bind(store);
  store.append = async (...args) => { await gate; return append(...args); };
  await recorder.start();
  recorder._recorder.emit(new Blob(['first'], { type: recorder.mimeType }));
  recorder._recorder.emit(new Blob(['second'], { type: recorder.mimeType }));
  track.dispatchEvent(new Event('ended'));
  release();
  const result = await recorder._completion;
  assert.equal(result.status, 'incomplete');
  assert.ok(result.bytes >= 11);
  assert.equal(store.chunks[0].sequence, 0);
  assert.equal(store.chunks[1].sequence, 1);
});
