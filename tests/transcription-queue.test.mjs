import assert from 'node:assert/strict';
import test from 'node:test';
import { DurableTranscriptionQueue } from '../apps/web/js/transcription-queue.js';

function harness() {
  const calls = [];
  const store = {
    async saveCloudConsent(consent) { calls.push(['consent', consent]); },
    async revokeCloudConsent(id) { calls.push(['revoke', id]); },
    async queueCloudJob(id, options) { calls.push(['queue', id, options]); },
  };
  const adapter = {
    disclosure: {
      id: 'synthetic', revision: '1', service: 'Synthetic test',
      destination: 'https://example.test/speech', region: 'synthetic',
      dataSent: 'synthetic audio', retention: 'synthetic only', cost: 'synthetic only',
      maxDiarizationDurationMs: 600_000, idempotentSubmission: true,
    },
    async inspectAudio() { throw new Error('Queue must not inspect audio'); },
    async transcribe() { throw new Error('Queue must not transmit audio'); },
  };
  return { calls, store, adapter, queue: new DurableTranscriptionQueue({ store, adapter }) };
}

test('no provider can approve or enqueue, and no data is sent', async () => {
  const { store, calls } = harness();
  const queue = new DurableTranscriptionQueue({ store });
  await assert.rejects(queue.approve({ confirmed: true, automatic: true }), /not configured/);
  await assert.rejects(queue.enqueue('synthetic', { automatic: true }), /not configured/);
  assert.equal(calls.length, 0);
});

test('approval persists a specific disclosure and queueing never invokes the adapter', async () => {
  const { queue, calls } = harness();
  await queue.approve({ confirmed: true, automatic: true });
  await queue.enqueue('synthetic-recording', { automatic: true });
  assert.equal(calls[0][0], 'consent');
  assert.equal(calls[0][1].confirmed, true);
  assert.equal(calls[0][1].automatic, true);
  assert.equal(calls[1][0], 'queue');
  assert.equal(calls[1][2].disclosure, calls[0][1].disclosure);
  assert.equal(calls[1][2].automatic, true);
});

test('manual and resume queue actions require explicit confirmation', async () => {
  const { queue, calls } = harness();
  await assert.rejects(queue.enqueue('synthetic', { automatic: false }), /confirmation/);
  await assert.rejects(queue.enqueue('synthetic', { automatic: true, resume: true }), /confirmation/);
  assert.equal(calls.length, 0);
});

test('revocation can remove saved consent even if the provider is unavailable', async () => {
  const { store, calls } = harness();
  const queue = new DurableTranscriptionQueue({ store });
  await queue.revoke('synthetic');
  assert.deepEqual(calls, [['revoke', 'synthetic']]);
});
