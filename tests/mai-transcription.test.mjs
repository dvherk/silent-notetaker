import assert from 'node:assert/strict';
import test from 'node:test';
import { MaiTranscriptionBoundary, normalizeMaiTranscript } from '../apps/web/js/mai-transcription.js';

function harness() {
  const calls = [];
  const adapter = {
    disclosure: {
      id: 'synthetic-provider', revision: '1', service: 'Synthetic MAI test',
      destination: 'https://example.test/speech', region: 'synthetic',
      dataSent: 'audio', retention: 'synthetic only', cost: 'synthetic only',
      maxDiarizationDurationMs: 600_000, idempotentSubmission: true,
    },
    async inspectAudio() { return { codec: 'mp3', channels: 1, bitrateKbps: 64 }; },
    async transcribe(request) {
      calls.push(request);
      return { phrases: [{ text: 'Synthetic speech.', speaker: 1, offsetMilliseconds: 10, durationMilliseconds: 100 }] };
    },
  };
  const audio = new Blob(['synthetic'], { type: 'audio/mpeg' });
  const record = { id: 'synthetic-id', status: 'complete', bytes: audio.size, durationMs: 1000 };
  return { adapter, audio, record, calls, boundary: new MaiTranscriptionBoundary(adapter) };
}

test('no provider and no explicit consent can transmit audio', async () => {
  const missing = new MaiTranscriptionBoundary();
  await assert.rejects(missing.transcribe({ record: {}, audio: new Blob(['x']) }), /not configured/);
  const { boundary, audio, record, calls } = harness();
  await assert.rejects(boundary.transcribe({ record, audio }), /consent/);
  assert.throws(() => boundary.approve({ confirmed: false, automatic: true }), /confirmation/);
  assert.equal(calls.length, 0);
});

test('automatic submission requires a specific, unchanged opt-in', async () => {
  const { boundary, adapter, audio, record, calls } = harness();
  boundary.approve({ confirmed: true, automatic: false });
  await assert.rejects(boundary.transcribe({ record, audio, automatic: true }), /consent/);
  boundary.approve({ confirmed: true, automatic: true });
  adapter.disclosure.region = 'changed region';
  await assert.rejects(boundary.transcribe({ record, audio, automatic: true }), /consent/);
  assert.equal(calls.length, 0);
  boundary.approve({ confirmed: true, automatic: true });
  const transcript = await boundary.transcribe({ record, audio, automatic: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].definition.enhancedMode.model, 'MAI-Transcribe-2');
  assert.equal(calls[0].definition.diarization.enabled, true);
  assert.equal(calls[0].idempotencyKey, 'synthetic-id');
  assert.equal(transcript[0].speaker, 1);
});

test('unverified formats, limits and incomplete recordings fail before upload', async () => {
  const { boundary, adapter, audio, record, calls } = harness();
  boundary.approve({ confirmed: true, automatic: false });
  adapter.inspectAudio = async () => ({ codec: 'opus', channels: 1, bitrateKbps: 48 });
  await assert.rejects(boundary.transcribe({ record, audio }), /MP3/);
  await assert.rejects(boundary.transcribe({ record: { ...record, status: 'incomplete' }, audio }), /incomplete/);
  await assert.rejects(boundary.transcribe({ record: { ...record, durationMs: 600_000 }, audio }), /limits/);
  delete adapter.disclosure.maxDiarizationDurationMs;
  assert.throws(() => boundary.approve({ confirmed: true, automatic: true }), /duration limit/);
  assert.equal(calls.length, 0);
});

test('revoking consent aborts an in-flight request without claiming remote deletion', async () => {
  const { boundary, adapter, audio, record } = harness();
  let release;
  let signal;
  adapter.transcribe = request => {
    signal = request.signal;
    return new Promise(resolve => { release = resolve; });
  };
  boundary.approve({ confirmed: true, automatic: true });
  const pending = boundary.transcribe({ record, audio, automatic: true });
  while (!release) await new Promise(resolve => setImmediate(resolve));
  boundary.revoke();
  assert.equal(signal.aborted, true);
  release({ phrases: [] });
  await assert.rejects(pending, /may already have reached/);
  await assert.rejects(boundary.transcribe({ record, audio }), /consent/);
});

test('MAI response preserves anonymous speaker IDs and timestamps', () => {
  assert.deepEqual(normalizeMaiTranscript({ phrases: [
    { text: 'Synthetic', speaker: 0, offsetMilliseconds: 4, durationMilliseconds: 5 },
    { text: 'Unknown', offsetMilliseconds: 9, durationMilliseconds: 5 },
  ] }), [
    { text: 'Synthetic', speaker: 0, offsetMilliseconds: 4, durationMilliseconds: 5 },
    { text: 'Unknown', speaker: null, offsetMilliseconds: 9, durationMilliseconds: 5 },
  ]);
  assert.throws(() => normalizeMaiTranscript({ phrases: [{ text: 'bad', speaker: 'Alice' }] }), /invalid/);
});
