import { LocalAudioRecorder } from './record-first.js';
import { RecordingStore } from './recording-store.js';
import { applySpeakerNames } from './speaker-review.js';

const store = new RecordingStore();
const startButton = document.getElementById('localRecordingStart');
const stopButton = document.getElementById('localRecordingStop');
const listButton = document.getElementById('localRecordingListToggle');
const list = document.getElementById('localRecordingList');
const status = document.getElementById('localRecordingStatus');
const liveStart = document.getElementById('startBtn');
const playbackUrls = new Set();
let storageReady = false;
let previousState = 'idle';

function message(text, active = false) {
  status.textContent = text;
  status.dataset.active = String(active);
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms)) return 'duration unknown';
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function extension(mimeType) {
  const type = (mimeType || '').toLowerCase();
  if (type.startsWith('audio/mpeg') || type.startsWith('audio/mp3')) return 'mp3';
  if (type.startsWith('audio/webm')) return 'webm';
  if (type.startsWith('audio/ogg')) return 'ogg';
  if (type.startsWith('audio/mp4')) return 'm4a';
  return 'bin';
}

function button(text, action) {
  const result = document.createElement('button');
  result.type = 'button';
  result.className = 'btn btn-ghost';
  result.textContent = text;
  result.addEventListener('click', () => {
    Promise.resolve().then(action).catch(error => message(`Recording error: ${error.message || error}`));
  });
  return result;
}

function revokePlaybackUrls() {
  for (const url of playbackUrls) URL.revokeObjectURL(url);
  playbackUrls.clear();
}

async function download(record) {
  const { blob } = await store.read(record.id);
  if (!blob.size) throw new Error('No saved audio is available for this recording');
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `recording-${record.id.slice(0, 12)}.${extension(record.mimeType)}`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function reviewEditor(record) {
  const container = document.createElement('div');
  container.className = 'recording-review';
  const fields = {};
  for (const [key, title] of [['transcript', 'Transcript'], ['notes', 'Notes']]) {
    const label = document.createElement('label');
    label.textContent = title;
    const input = document.createElement('textarea');
    input.value = record.review?.[key] || '';
    input.placeholder = key === 'transcript'
      ? 'Add or correct a transcript. Cloud transcription is not configured.'
      : 'Add or review notes locally.';
    label.appendChild(input);
    container.appendChild(label);
    fields[key] = input;
  }
  container.appendChild(button('Save review locally', async () => {
    await store.saveReview(record.id, { transcript: fields.transcript.value, notes: fields.notes.value });
    message('Transcript and notes saved locally.');
  }));
  const explanation = document.createElement('p');
  explanation.className = 'recording-meta';
  explanation.textContent = 'Speaker labels are anonymous. Enter a name only after reviewing and confirming it; names are not inferred.';
  container.appendChild(explanation);
  const labelField = document.createElement('label');
  labelField.textContent = 'Anonymous speaker label';
  const labelInput = document.createElement('input');
  labelInput.placeholder = 'Speaker 1';
  labelField.appendChild(labelInput);
  const nameField = document.createElement('label');
  nameField.textContent = 'Confirmed name';
  const nameInput = document.createElement('input');
  nameInput.maxLength = 100;
  nameField.appendChild(nameInput);
  container.append(labelField, nameField);
  const mappings = document.createElement('div');
  const renderMappings = async () => {
    const current = await store.get(record.id);
    mappings.replaceChildren();
    for (const [label, name] of Object.entries(current.review?.speakerNames || {})) {
      const row = document.createElement('div');
      const text = document.createElement('span');
      text.textContent = `${label} -> ${name} `;
      row.append(text, button(`Remove ${label} mapping`, async () => {
        await store.removeSpeakerName(record.id, label);
        await renderMappings();
        message('Speaker mapping removed.');
      }));
      mappings.appendChild(row);
    }
  };
  container.appendChild(button('Confirm speaker mapping', async () => {
    await store.setSpeakerName(record.id, labelInput.value.trim(), nameInput.value);
    labelInput.value = '';
    nameInput.value = '';
    await renderMappings();
    message('Speaker mapping confirmed locally.');
  }));
  container.appendChild(mappings);
  renderMappings().catch(error => message(`Could not load speaker mappings: ${error.message || error}`));
  const preview = document.createElement('pre');
  preview.style.whiteSpace = 'pre-wrap';
  const renderPreview = async () => {
    const current = await store.get(record.id);
    return applySpeakerNames(fields.transcript.value, current.review?.speakerNames);
  };
  container.appendChild(button('Preview mapped transcript', async () => {
    preview.textContent = await renderPreview();
  }));
  container.appendChild(button('Download reviewed text', async () => {
    const text = `# Transcript\n\n${await renderPreview()}\n\n# Notes\n\n${fields.notes.value}\n`;
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `review-${record.id.slice(0, 12)}.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }));
  container.appendChild(preview);
  return container;
}

async function renderList() {
  const records = await store.list();
  revokePlaybackUrls();
  list.replaceChildren();
  if (!records.length) {
    const empty = document.createElement('p');
    empty.className = 'recording-meta';
    empty.textContent = 'No local recordings yet.';
    list.appendChild(empty);
    return;
  }
  for (const record of records) {
    const item = document.createElement('article');
    item.className = 'recording-item';
    const title = document.createElement('strong');
    title.textContent = record.title;
    item.appendChild(title);
    const meta = document.createElement('p');
    meta.className = 'recording-meta';
    const state = record.status === 'recording'
      ? 'Recording or interrupted in another tab; saved parts may be incomplete'
      : record.status === 'incomplete' ? 'Incomplete; saved parts may not play' : 'Saved locally';
    const bitrate = record.reportedBitrate ? ` · recorder reports ${Math.round(record.reportedBitrate / 1000)} kbps` : '';
    const channels = record.inputChannels ? ` · microphone reports ${record.inputChannels} channel(s)` : ' · channel count unverified';
    meta.textContent = `${state} · ${formatBytes(record.bytes)} · ${formatDuration(record.durationMs)} · ${record.mimeType || 'format unknown'}${bitrate}${channels}`;
    item.appendChild(meta);
    if (record.error) {
      const error = document.createElement('p');
      error.className = 'recording-meta';
      error.textContent = `Reason: ${record.error}`;
      item.appendChild(error);
    }
    const actions = document.createElement('div');
    actions.className = 'recording-actions';
    const preview = document.createElement('div');
    const play = button('Play', async () => {
      const { blob } = await store.read(record.id);
      if (!blob.size) throw new Error('No saved audio is available for this recording');
      const url = URL.createObjectURL(blob);
      playbackUrls.add(url);
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.src = url;
      preview.replaceChildren(audio);
      audio.addEventListener('error', () => message('This browser could not play the saved audio. Download it for recovery.'));
    });
    const save = button('Download audio', () => download(record));
    play.disabled = save.disabled = !record.bytes;
    actions.append(play, save);
    const review = document.createElement('div');
    const edit = button('Review transcript and notes', async () => {
      review.replaceChildren(reviewEditor(await store.get(record.id)));
    });
    actions.appendChild(edit);
    const remove = button('Delete', async () => {
      if (!confirm('Delete this recording and its local transcript and notes? This cannot be undone. If another tab is recording it, saving there will fail.')) return;
      await store.remove(record.id);
      await renderList();
      message('Recording and local review deleted.');
    });
    remove.disabled = recorder.busy && record.id === recorder.id;
    actions.appendChild(remove);
    item.append(actions, preview, review);
    list.appendChild(item);
  }
}

const recorder = new LocalAudioRecorder({
  store,
  onChange(event) {
    const active = event.state === 'recording';
    message(`${event.message}${event.bytes ? ` · ${formatBytes(event.bytes)} saved` : ''}`, active);
    startButton.disabled = !storageReady || recorder.busy;
    stopButton.hidden = !recorder.busy;
    stopButton.disabled = event.state === 'stopping';
    stopButton.textContent = event.state === 'starting' ? 'Cancel' : 'Stop recording';
    liveStart.disabled = recorder.busy;
    if (event.state === 'idle' && previousState !== 'idle') {
      renderList().catch(error => message(`Could not load recordings: ${error.message || error}`));
    }
    previousState = event.state;
  },
});

window.recordFirstIsBusy = () => recorder.busy;
window.addEventListener('beforeunload', event => {
  if (recorder.busy) { event.preventDefault(); event.returnValue = ''; }
});

startButton.addEventListener('click', async () => {
  if (!window.recordFirstCanStart?.()) {
    message('Stop live transcription before starting a local audio recording.');
    return;
  }
  try {
    await recorder.start(document.getElementById('meetingTitle').value);
  } catch (error) {
    if (error.name !== 'AbortError') message(`Could not start recording: ${error.message || error}`);
  }
});

stopButton.addEventListener('click', async () => {
  try { await recorder.stop(); }
  catch (error) { message(`Could not finish recording: ${error.message || error}`); }
});

listButton.addEventListener('click', async () => {
  list.hidden = !list.hidden;
  listButton.setAttribute('aria-expanded', String(!list.hidden));
  if (!list.hidden) {
    try {
      await store.open();
      storageReady = true;
      startButton.disabled = recorder.busy;
      await renderList();
    } catch (error) {
      message(`Local recording storage is unavailable: ${error.message || error}`);
    }
  }
});

store.open().then(async () => {
  storageReady = true;
  startButton.disabled = false;
  message('Ready for local recording. Microphone permission is requested when you start.');
  await renderList();
}).catch(error => message(`Local recording storage is unavailable: ${error.message || error}`));
