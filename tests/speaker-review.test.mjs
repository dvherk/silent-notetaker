import assert from 'node:assert/strict';
import test from 'node:test';
import { applySpeakerNames, formatSpeakerSegments, validateSpeakerName } from '../apps/web/js/speaker-review.js';

test('only explicit speaker-label mappings are applied to transcript line labels', () => {
  const transcript = 'Speaker 1: Hello\nSpeaker 10: Hello\nSpeaker 2: Speaker 1 is mentioned';
  assert.equal(applySpeakerNames(transcript, { 'Speaker 1': 'Alex' }),
    'Alex: Hello\nSpeaker 10: Hello\nSpeaker 2: Speaker 1 is mentioned');
  assert.equal(applySpeakerNames(transcript), transcript);
});

test('speaker mappings reject ambiguous labels and multiline names', () => {
  assert.deepEqual(validateSpeakerName('Speaker 0', ' Alex '), { label: 'Speaker 0', name: 'Alex' });
  assert.throws(() => validateSpeakerName('Alice', 'Alex'), /anonymous label/);
  assert.throws(() => validateSpeakerName('Speaker 01', 'Alex'), /anonymous label/);
  assert.throws(() => validateSpeakerName('Speaker 1', 'A\nB'), /one line/);
  assert.throws(() => validateSpeakerName('Speaker 1', ' '), /speaker name/i);
});

test('structured segments retain anonymous speakers unless mapped', () => {
  const segments = [
    { speaker: 1, text: 'First' },
    { speaker: 2, text: 'Second' },
    { speaker: null, text: 'Unknown' },
  ];
  assert.equal(formatSpeakerSegments(segments, { 'Speaker 1': 'Alex' }),
    'Alex: First\nSpeaker 2: Second\nUnknown');
});
