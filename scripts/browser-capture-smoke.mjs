import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const browser = process.env.SILENT_BROWSER_BIN;
if (!browser) {
  console.error('Set SILENT_BROWSER_BIN to a Chrome or Edge executable.');
  process.exitCode = 1;
} else {
  await run(browser);
}

async function waitFor(fn, description, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function run(browserPath) {
  const capture = await readFile(new URL('../apps/web/js/capture.js', import.meta.url));
  const recordFirstSmoke = process.env.SILENT_RECORD_FIRST_SMOKE === '1';
  const whisperWorkerSmoke = process.env.SILENT_WHISPER_WORKER_SMOKE === '1';
  const appShellSmoke = process.env.SILENT_APP_SHELL_SMOKE === '1' || whisperWorkerSmoke;
  const storageSmoke = process.env.SILENT_STORAGE_WASM_SMOKE === '1' || appShellSmoke;
  const appShell = appShellSmoke || recordFirstSmoke ? await readFile(new URL('../index.html', import.meta.url)) : null;
  const extraAssets = new Map();
  async function addPackageFiles(directory, prefix) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const url = `${prefix}/${encodeURIComponent(entry.name)}`;
      if (entry.isDirectory()) {
        await addPackageFiles(path, url);
      } else if (entry.isFile()) {
        const type = entry.name.endsWith('.wasm') ? 'application/wasm'
          : /\.(m?js)$/.test(entry.name) ? 'text/javascript' : 'application/octet-stream';
        extraAssets.set(url, { content: await readFile(path), type });
      }
    }
  }
  if (storageSmoke) {
    extraAssets.set('/storage-fixture.js', {
      content: await readFile(new URL('./browser-storage-fixture.mjs', import.meta.url)),
      type: 'text/javascript',
    });
    extraAssets.set('/storage-engine.js', {
      content: await readFile(new URL('../storage-engine.js', import.meta.url)),
      type: 'text/javascript',
    });
    extraAssets.set('/silent-web-loader.js', {
      content: await readFile(new URL('../silent-web-loader.js', import.meta.url)),
      type: 'text/javascript',
    });
    for (const name of ['session-engine.js', 'notes-engine.js', 'whisper-engine.js']) {
      extraAssets.set(`/${name}`, {
        content: await readFile(new URL(`../${name}`, import.meta.url)),
        type: 'text/javascript',
      });
    }
    extraAssets.set('/apps/web/js/transformers-host.js', {
      content: await readFile(new URL('../apps/web/js/transformers-host.js', import.meta.url)),
      type: 'text/javascript',
    });
    const packageDirectory = process.env.SILENT_WEB_PKG_DIR ||
      fileURLToPath(new URL('../crates/silent-web/pkg/', import.meta.url));
    await addPackageFiles(packageDirectory,
      '/crates/silent-web/pkg');
  }
  if (appShellSmoke || recordFirstSmoke) {
    const root = fileURLToPath(new URL('../', import.meta.url));
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.isFile() && /\.(m?js)$/.test(entry.name)) {
        extraAssets.set(`/${encodeURIComponent(entry.name)}`, {
          content: await readFile(join(root, entry.name)), type: 'text/javascript',
        });
      }
    }
    await addPackageFiles(fileURLToPath(new URL('../apps/web/js/', import.meta.url)), '/apps/web/js');
  }
  const profile = await mkdtemp(join(tmpdir(), 'silent-capture-smoke-'));
  const server = createServer((request, response) => {
    response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    response.setHeader('Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:; connect-src 'self' blob:; media-src 'self' blob:");
    if (request.url === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end(appShell || '<!doctype html><title>Capture smoke test</title>');
    } else if (request.url === '/capture.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript' });
      response.end(capture);
    } else if (extraAssets.has(request.url)) {
      const asset = extraAssets.get(request.url);
      response.writeHead(200, { 'Content-Type': asset.type });
      response.end(asset.content);
    } else {
      console.error(`Browser smoke server: no asset for ${request.url}`);
      response.writeHead(404);
      response.end();
    }
  });

  let connection;
  let browserProcess;
  let debugPort;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const url = `http://127.0.0.1:${server.address().port}/`;
    browserProcess = spawn(browserPath, [
      '--headless=new',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--no-first-run',
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      url,
    ], { stdio: 'ignore' });
    let launchError;
    browserProcess.once('error', error => { launchError = error; });

    debugPort = await waitFor(async () => {
      if (launchError) throw launchError;
      try {
        return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0];
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'EBUSY') return null;
        throw error;
      }
    }, 'browser debugging port');
    const target = await waitFor(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
          signal: AbortSignal.timeout(2000),
        });
        const targets = await response.json();
        return targets.find(item => item.type === 'page' && item.url === url);
      } catch (error) {
        if (error.cause?.code === 'ECONNREFUSED' || error.name === 'TimeoutError') return null;
        throw error;
      }
    }, 'capture test page');
    connection = await connect(target.webSocketDebuggerUrl);
    await waitFor(async () => {
      try {
        const page = await evaluate(connection, '({ href: location.href, ready: document.readyState })');
        return page.href === url && page.ready === 'complete';
      } catch (error) {
        if (/execution context/i.test(error.message)) return false;
        throw error;
      }
    }, 'capture test page load');

    if (recordFirstSmoke) {
      await waitFor(() => evaluate(connection,
        "!document.getElementById('localRecordingStart').disabled"), 'local recorder readiness');
      await evaluate(connection, `(async () => {
        const { RecordingStore } = await import('./apps/web/js/recording-store.js');
        const { DurableTranscriptionQueue } = await import('./apps/web/js/transcription-queue.js');
        window.syntheticRecordingStore = new RecordingStore();
        window.SyntheticTranscriptionQueue = DurableTranscriptionQueue;
        await window.syntheticRecordingStore.open();
      })()`);
    }

    if (appShellSmoke) {
      await evaluate(connection, `(async () => {
        await app._sessionReady;
        await Promise.all([
          _ensureStorageLoaded(), _ensureNotesLoaded(),
          _ensureFinalNotesPolicy(), _ensureExportsLoaded(),
          import('./apps/web/js/capture.js'),
          ${whisperWorkerSmoke ? "import('./whisper-engine.js')" : 'Promise.resolve()'},
        ]);
        if (!app.session.ready || !crossOriginIsolated) throw new Error('App shell did not initialize');
        saveSettings({ ...loadSettings(), model: ${JSON.stringify(whisperWorkerSmoke ? 'onnx-community/whisper-tiny.en' : 'nemotron')}, qwenModel: 'off',
          smartQuestions: false, screenshots: false, claudeBridge: false });
        app._syncSessionConfig();
        window.appSmokeSamples = 0;
        ${whisperWorkerSmoke ? `
          window.appSmokeDecoded = 0;
          window.appSmokeSession = 1;
          window.appSmokeWorkers = 0;
          window.Worker = class {
            constructor() { window.appSmokeWorkers++; }
            postMessage(message) {
              if (message.type === 'init') setTimeout(() => this.onmessage?.({ data: { type: 'ready' } }), 20);
              if (message.type === 'transcribe') setTimeout(() => {
                window.appSmokeDecoded++;
                if (message.chunk > 0) window.appSmokeTailSamples = message.audio.length;
                this.onmessage?.({ data: { type: 'decoded', chunk: message.chunk,
                  text: window.appSmokeSession === 2
                    ? 'Synthetic second meeting was successfully resumed.'
                    : message.chunk === 0
                    ? 'After a long debate we have decided to ship on Friday.'
                    : 'The synthetic final follow up will be reviewed tomorrow.' } });
              }, 20);
            }
            terminate() {}
          };
        ` : `
          TranscriptionManager.prototype.startNemotron = async function() {
            this.engine = 'nemotron';
            await this._startAudioCapture(samples => {
              if (samples.length) window.appSmokeSamples++;
            });
          };
        `}
      })()`);
    }

    const first = await evaluate(connection, `(async () => {
      const { CaptureGraph } = await import(location.origin + '/capture.js');
      const state = window.captureSmoke = { firstSamples: 0, secondSamples: 0 };
      const graph = state.graph = new CaptureGraph({
        onSamples(samples) { if (samples.length) state.firstSamples++; }
      });
      await graph.startAudioCapture();
      const track = graph.mediaStream.getAudioTracks()[0];
      const sampleRate = graph.audioContext.sampleRate;
      state.oldHandler = graph.processor.port.onmessage;
      await new Promise((resolve, reject) => {
        const timer = setInterval(() => {
          if (state.firstSamples > 0) { clearInterval(timer); clearTimeout(timeout); resolve(); }
        }, 20);
        const timeout = setTimeout(() => { clearInterval(timer); reject(new Error('No fake microphone samples')); }, 12000);
      });
      graph.stop();
      return { sampleRate, samples: state.firstSamples, trackState: track.readyState };
    })()`);
    assert.equal(first.sampleRate, 16_000);
    assert.ok(first.samples > 0);
    assert.equal(first.trackState, 'ended');

    await connection.send('Network.enable');
    await connection.send('Network.emulateNetworkConditions', {
      offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
    });
    const second = await evaluate(connection, `(async () => {
      const state = window.captureSmoke;
      await state.graph.startAudioCapture(samples => { if (samples.length) state.secondSamples++; });
      const before = state.firstSamples;
      state.oldHandler({ data: [0.25] });
      const staleSamplesIgnored = state.firstSamples === before;
      const track = state.graph.mediaStream.getAudioTracks()[0];
      await new Promise((resolve, reject) => {
        const timer = setInterval(() => {
          if (state.secondSamples > 0) { clearInterval(timer); clearTimeout(timeout); resolve(); }
        }, 20);
        const timeout = setTimeout(() => { clearInterval(timer); reject(new Error('No offline fake microphone samples')); }, 12000);
      });
      state.graph.stop();
      return { offline: !navigator.onLine, samples: state.secondSamples, trackState: track.readyState, staleSamplesIgnored };
    })()`);
    assert.equal(second.offline, true);
    assert.ok(second.samples > 0);
    assert.equal(second.trackState, 'ended');
    assert.equal(second.staleSamplesIgnored, true);
    console.log(JSON.stringify({ first, second }, null, 2));
    if (recordFirstSmoke) {
      connection.clearRequests();
      await evaluate(connection, `(() => {
        document.getElementById('meetingTitle').value = 'Synthetic local recording';
        document.getElementById('localRecordingStart').click();
      })()`);
      await waitFor(() => evaluate(connection,
        "document.getElementById('localRecordingStatus').dataset.active === 'true'"),
      'local recording start');
      await evaluate(connection, `(async () => {
        if (!document.getElementById('startBtn').disabled || !window.recordFirstIsBusy()) {
          throw new Error('Live transcription was not disabled during local recording');
        }
        await app.start();
        if (!window.recordFirstIsBusy()) throw new Error('Local recording was interrupted by live start');
      })()`);
      await waitFor(async () => {
        const records = await evaluate(connection,
          "window.syntheticRecordingStore.list().then(rows => rows.map(row => ({ status: row.status, bytes: row.bytes })))");
        return records.some(record => record.status === 'recording' && record.bytes > 0);
      }, 'an incrementally saved audio chunk', 20_000);
      const interim = await evaluate(connection, `(async () => {
        const [record] = await window.syntheticRecordingStore.list();
        if (!record || record.status !== 'recording' || !record.bytes) throw new Error('No incremental recording');
        sessionStorage.setItem('syntheticLocalRecordingId', record.id);
        document.getElementById('localRecordingStop').click();
        return { bytes: record.bytes, mimeType: record.mimeType };
      })()`);
      await waitFor(async () => {
        const record = await evaluate(connection,
          "window.syntheticRecordingStore.get(sessionStorage.getItem('syntheticLocalRecordingId'))");
        return record.status === 'complete';
      }, 'local recording finalization', 20_000);
      const completed = await evaluate(connection, `(async () => {
        document.getElementById('localRecordingListToggle').click();
        const record = await window.syntheticRecordingStore.get(sessionStorage.getItem('syntheticLocalRecordingId'));
        const data = await window.syntheticRecordingStore.read(record.id);
        if (!record.bytes || data.blob.size !== record.bytes || !record.mimeType) {
          throw new Error('Saved synthetic audio or its actual MIME type is missing');
        }
        return { status: record.status, bytes: record.bytes, chunks: record.chunkCount, mimeType: record.mimeType };
      })()`);
      await waitFor(() => evaluate(connection,
        "document.querySelectorAll('#localRecordingList .recording-item').length === 1"), 'local recording list');
      await evaluate(connection, `(() => {
        const buttons = [...document.querySelectorAll('#localRecordingList button')];
        buttons.find(button => button.textContent === 'Review transcript and notes').click();
        buttons.find(button => button.textContent === 'Play').click();
      })()`);
      await waitFor(() => evaluate(connection,
        "document.querySelectorAll('#localRecordingList textarea').length === 2"), 'local review editor');
      await evaluate(connection, `(() => {
        const fields = document.querySelectorAll('#localRecordingList textarea');
        fields[0].value = 'Speaker 1: Synthetic reviewed transcript';
        fields[1].value = 'Synthetic reviewed notes';
      })()`);
      await waitFor(() => evaluate(connection,
        "!!document.querySelector('#localRecordingList audio')"), 'local playback control');
      await evaluate(connection, `(async () => {
        const audio = document.querySelector('#localRecordingList audio');
        await audio.play();
        for (let attempt = 0; attempt < 50 && audio.currentTime <= 0; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (audio.currentTime <= 0) throw new Error('Synthetic local audio did not play: ' +
          JSON.stringify({ duration: audio.duration, paused: audio.paused, ended: audio.ended,
            readyState: audio.readyState, error: audio.error?.code }));
        audio.pause();
      })()`);
      await evaluate(connection,
        "[...document.querySelectorAll('#localRecordingList button')].find(button => button.textContent === 'Save review locally').click()");
      await waitFor(async () => {
        const review = await evaluate(connection,
          "window.syntheticRecordingStore.get(sessionStorage.getItem('syntheticLocalRecordingId')).then(row => row.review)");
        return review?.transcript === 'Speaker 1: Synthetic reviewed transcript' && review?.notes === 'Synthetic reviewed notes';
      }, 'local review save');
      await evaluate(connection, `(() => {
        const fields = document.querySelectorAll('#localRecordingList .recording-review input');
        fields[0].value = 'Speaker 1';
        fields[1].value = 'Synthetic speaker';
        [...document.querySelectorAll('#localRecordingList button')]
          .find(button => button.textContent === 'Confirm speaker mapping').click();
      })()`);
      await waitFor(async () => {
        const review = await evaluate(connection,
          "window.syntheticRecordingStore.get(sessionStorage.getItem('syntheticLocalRecordingId')).then(row => row.review)");
        return review?.speakerNames?.['Speaker 1'] === 'Synthetic speaker';
      }, 'explicit speaker mapping');
      await evaluate(connection,
        "[...document.querySelectorAll('#localRecordingList button')].find(button => button.textContent === 'Preview mapped transcript').click()");
      await waitFor(() => evaluate(connection,
        "document.querySelector('#localRecordingList pre')?.textContent === 'Synthetic speaker: Synthetic reviewed transcript'"),
      'mapped transcript preview');
      const expectedExport = await evaluate(connection, `(async () => {
        const id = sessionStorage.getItem('syntheticLocalRecordingId');
        const { record, blob } = await window.syntheticRecordingStore.read(id);
        const type = (record.mimeType || '').toLowerCase();
        const extension = type.startsWith('audio/mpeg') || type.startsWith('audio/mp3') ? 'mp3'
          : type.startsWith('audio/webm') ? 'webm' : type.startsWith('audio/ogg') ? 'ogg'
          : type.startsWith('audio/mp4') ? 'm4a' : 'bin';
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
        return { filename: 'recording-' + id.slice(0, 12) + '.' + extension, bytes: blob.size,
          sha256: Array.from(digest, value => value.toString(16).padStart(2, '0')).join('') };
      })()`);
      const downloadDirectory = join(profile, 'synthetic-downloads');
      await mkdir(downloadDirectory);
      await connection.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDirectory });
      await evaluate(connection,
        "[...document.querySelectorAll('#localRecordingList button')].find(button => button.textContent === 'Download audio').click()");
      const downloaded = await waitFor(async () => {
        try { return await readFile(join(downloadDirectory, expectedExport.filename)); }
        catch (error) {
          if (error.code === 'ENOENT' || error.code === 'EBUSY') return null;
          throw error;
        }
      }, 'synthetic audio download');
      assert.equal(downloaded.length, completed.bytes);
      assert.equal(createHash('sha256').update(downloaded).digest('hex'), expectedExport.sha256);
      const exportData = { filename: expectedExport.filename, bytes: downloaded.length, verified: true };
      if (process.env.SILENT_RECORD_CONVERT_SMOKE === '1') {
        if (!completed.mimeType.startsWith('audio/webm')) {
          throw new Error('Synthetic conversion test requires a browser-generated WebM recording');
        }
        const source = join(downloadDirectory, expectedExport.filename);
        const output = join(downloadDirectory, 'synthetic-converted.mp3');
        execFileSync(process.platform === 'win32' ? 'python' : 'python3', [
          fileURLToPath(new URL('./convert-recording.py', import.meta.url)), source, output,
        ], { timeout: 120_000, stdio: 'pipe' });
        const converted = await readFile(output);
        assert.ok(converted.length > 0);
        assert.equal(createHash('sha256').update(await readFile(source)).digest('hex'), expectedExport.sha256);
        exportData.mp3Bytes = converted.length;
        exportData.sourcePreserved = true;
      }
      await evaluate(connection,
        "[...document.querySelectorAll('#localRecordingList button')].find(button => button.textContent === 'Download reviewed text').click()");
      const reviewName = expectedExport.filename.replace(/^recording-/, 'review-').replace(/\.[^.]+$/, '.md');
      const downloadedReview = await waitFor(async () => {
        try { return await readFile(join(downloadDirectory, reviewName), 'utf8'); }
        catch (error) {
          if (error.code === 'ENOENT' || error.code === 'EBUSY') return null;
          throw error;
        }
      }, 'synthetic review download');
      assert.match(downloadedReview, /Synthetic speaker: Synthetic reviewed transcript/);
      const queueResult = await evaluate(connection, `(async () => {
        const id = sessionStorage.getItem('syntheticLocalRecordingId');
        let transmissions = 0;
        const adapter = {
          disclosure: {
            id: 'synthetic-provider', revision: '1', service: 'Synthetic service',
            destination: 'https://example.test/speech', region: 'synthetic',
            dataSent: 'synthetic audio', retention: 'synthetic only', cost: 'synthetic only',
            maxDiarizationDurationMs: 600000, idempotentSubmission: true,
          },
          async inspectAudio() { throw new Error('Queue must not inspect audio'); },
          async transcribe() { transmissions++; throw new Error('Queue must not transmit'); },
        };
        const queue = new window.SyntheticTranscriptionQueue({ store: window.syntheticRecordingStore, adapter });
        const expectFailure = async (action, label) => {
          let failed = false;
          try { await action(); } catch { failed = true; }
          if (!failed) throw new Error(label + ' unexpectedly succeeded');
        };
        await expectFailure(() => queue.enqueue(id, { automatic: true }), 'Unconsented queue');
        await queue.approve({ confirmed: true, automatic: false });
        await expectFailure(() => queue.enqueue(id, { automatic: true }), 'Unapproved automatic queue');
        await queue.enqueue(id, { confirmed: true });
        let [job] = await window.syntheticRecordingStore.listCloudJobs();
        if (job?.status !== 'awaiting-conversion') throw new Error('WebM job did not wait for conversion');
        await queue.revoke();
        [job] = await window.syntheticRecordingStore.listCloudJobs();
        if (job?.status !== 'paused') throw new Error('Revocation did not pause the queued job');
        await queue.approve({ confirmed: true, automatic: true });
        await queue.enqueue(id, { automatic: true, resume: true, confirmed: true });
        adapter.disclosure.cost = 'synthetic updated';
        await queue.approve({ confirmed: true, automatic: true });
        [job] = await window.syntheticRecordingStore.listCloudJobs();
        if (job?.status !== 'paused') throw new Error('Changed provider terms did not pause the job');
        await queue.enqueue(id, { automatic: true, resume: true, confirmed: true });
        await Promise.allSettled([
          queue.revoke(),
          queue.enqueue(id, { automatic: true, resume: true, confirmed: true }),
        ]);
        [job] = await window.syntheticRecordingStore.listCloudJobs();
        if (await window.syntheticRecordingStore.getCloudConsent('synthetic-provider') ||
          job?.status !== 'paused' || transmissions !== 0) {
          throw new Error('Concurrent revocation left an active job or transmitted data');
        }
        await queue.approve({ confirmed: true, automatic: true });
        return { status: job.status, transmissions, consentPersisted: true };
      })()`);
      assert.deepEqual(queueResult, { status: 'paused', transmissions: 0, consentPersisted: true });
      const externalRequests = connection.requests().filter(request =>
        !request.startsWith(url) && !request.startsWith('blob:') && !request.startsWith('data:'));
      assert.deepEqual(externalRequests, [], 'Local recording initiated an external network request');
      console.log(JSON.stringify({ localRecording: {
        interim, completed, exportData, localReview: true, queue: queueResult, externalRequests: 0,
      } }, null, 2));

      await evaluate(connection, `(() => {
        document.getElementById('meetingTitle').value = 'Synthetic interrupted recording';
        document.getElementById('localRecordingStart').click();
      })()`);
      await waitFor(() => evaluate(connection,
        "document.getElementById('localRecordingStatus').dataset.active === 'true'"),
      'second local recording start');
      await waitFor(async () => {
        const record = await evaluate(connection,
          "window.syntheticRecordingStore.list().then(rows => rows.find(row => row.title === 'Synthetic interrupted recording'))");
        return record?.status === 'recording' && record.bytes > 0;
      }, 'interrupted recording checkpoint', 20_000);
      await evaluate(connection, `(async () => {
        const record = (await window.syntheticRecordingStore.list())
          .find(row => row.title === 'Synthetic interrupted recording');
        sessionStorage.setItem('syntheticInterruptedRecordingId', record.id);
      })()`);
      assert.deepEqual(connection.requests().filter(request =>
        !request.startsWith(url) && !request.startsWith('blob:') && !request.startsWith('data:')),
      [], 'Local recording initiated an external network request');
      await connection.send('Network.emulateNetworkConditions', {
        offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
      });
      await connection.send('Page.enable');
      await connection.send('Page.reload');
      await delay(500);
      if (connection.dialogOpen()) {
        await connection.send('Page.handleJavaScriptDialog', { accept: true });
      }
      await waitFor(async () => {
        try {
          return await evaluate(connection,
            "document.readyState === 'complete' && !document.getElementById('localRecordingStart').disabled");
        } catch (error) {
          if (/execution context/i.test(error.message)) return false;
          throw error;
        }
      }, 'local recording page reload');
      const recovered = await evaluate(connection, `(async () => {
        const { RecordingStore } = await import('./apps/web/js/recording-store.js');
        window.syntheticRecordingStore = new RecordingStore();
        const id = sessionStorage.getItem('syntheticLocalRecordingId');
        const record = await window.syntheticRecordingStore.get(id);
        const interrupted = await window.syntheticRecordingStore.get(
          sessionStorage.getItem('syntheticInterruptedRecordingId'));
        const jobs = await window.syntheticRecordingStore.listCloudJobs();
        const consent = await window.syntheticRecordingStore.getCloudConsent('synthetic-provider');
        if (record.review?.transcript !== 'Speaker 1: Synthetic reviewed transcript' ||
          record.review?.speakerNames?.['Speaker 1'] !== 'Synthetic speaker' ||
          record.review?.notes !== 'Synthetic reviewed notes' || !(await window.syntheticRecordingStore.read(id)).blob.size ||
          jobs.length !== 1 || jobs[0].status !== 'paused' || consent?.automatic !== true) {
          throw new Error('Recording or local review did not survive reload');
        }
        const { DurableTranscriptionQueue } = await import('./apps/web/js/transcription-queue.js');
        const adapter = {
          disclosure: { id: 'synthetic-provider', revision: '1', service: 'Synthetic service',
            destination: 'https://example.test/speech', region: 'synthetic',
            dataSent: 'synthetic audio', retention: 'synthetic only', cost: 'synthetic updated',
            maxDiarizationDurationMs: 600000, idempotentSubmission: true },
          async inspectAudio() { throw new Error('Queue must not inspect audio'); },
          async transcribe() { throw new Error('Queue must not transmit'); },
        };
        const queue = new DurableTranscriptionQueue({ store: window.syntheticRecordingStore, adapter });
        await queue.enqueue(id, { automatic: true, resume: true, confirmed: true });
        if ((await window.syntheticRecordingStore.listCloudJobs())[0].status !== 'awaiting-conversion') {
          throw new Error('Explicit queue resume failed after reload');
        }
        await queue.revoke();
        if ((await window.syntheticRecordingStore.listCloudJobs())[0].status !== 'paused' ||
          await window.syntheticRecordingStore.getCloudConsent('synthetic-provider')) {
          throw new Error('Consent revocation did not persist');
        }
        if (interrupted.status !== 'recording' || interrupted.bytes <= 0 ||
          !(await window.syntheticRecordingStore.read(interrupted.id)).blob.size) {
          throw new Error('Interrupted recording checkpoint was not recoverable');
        }
        document.getElementById('localRecordingListToggle').click();
        return { status: record.status, bytes: record.bytes, reviewPersisted: true,
          interruptedBytes: interrupted.bytes, interruptedStatus: interrupted.status };
      })()`);
      await waitFor(() => evaluate(connection,
        "document.querySelectorAll('#localRecordingList .recording-item').length === 2"), 'recovered recording list');
      const interruptedExport = await evaluate(connection, `(async () => {
        const id = sessionStorage.getItem('syntheticInterruptedRecordingId');
        const { record, blob } = await window.syntheticRecordingStore.read(id);
        const type = (record.mimeType || '').toLowerCase();
        const extension = type.startsWith('audio/mpeg') || type.startsWith('audio/mp3') ? 'mp3'
          : type.startsWith('audio/webm') ? 'webm' : type.startsWith('audio/ogg') ? 'ogg'
          : type.startsWith('audio/mp4') ? 'm4a' : 'bin';
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
        return { filename: 'recording-' + id.slice(0, 12) + '.' + extension, bytes: blob.size,
          sha256: Array.from(digest, value => value.toString(16).padStart(2, '0')).join('') };
      })()`);
      await evaluate(connection, `(() => {
        const item = [...document.querySelectorAll('#localRecordingList .recording-item')]
          .find(row => row.querySelector('strong').textContent === 'Synthetic interrupted recording');
        [...item.querySelectorAll('button')].find(button => button.textContent === 'Download audio').click();
      })()`);
      const interruptedDownload = await waitFor(async () => {
        try { return await readFile(join(downloadDirectory, interruptedExport.filename)); }
        catch (error) {
          if (error.code === 'ENOENT' || error.code === 'EBUSY') return null;
          throw error;
        }
      }, 'interrupted audio download');
      assert.equal(interruptedDownload.length, interruptedExport.bytes);
      assert.equal(createHash('sha256').update(interruptedDownload).digest('hex'), interruptedExport.sha256);
      await evaluate(connection, `(() => {
        const item = [...document.querySelectorAll('#localRecordingList .recording-item')]
          .find(row => row.querySelector('strong').textContent === 'Synthetic local recording');
        [...item.querySelectorAll('button')].find(button => button.textContent === 'Review transcript and notes').click();
      })()`);
      await waitFor(() => evaluate(connection,
        "[...document.querySelectorAll('#localRecordingList button')].some(button => button.textContent === 'Remove Speaker 1 mapping')"),
      'recovered speaker mapping');
      await evaluate(connection,
        "[...document.querySelectorAll('#localRecordingList button')].find(button => button.textContent === 'Remove Speaker 1 mapping').click()");
      await waitFor(async () => {
        const record = await evaluate(connection,
          "window.syntheticRecordingStore.get(sessionStorage.getItem('syntheticLocalRecordingId'))");
        return !Object.hasOwn(record.review?.speakerNames || {}, 'Speaker 1');
      }, 'speaker mapping removal');
      await evaluate(connection, `(() => {
        window.confirm = () => true;
        [...document.querySelectorAll('#localRecordingList .recording-item')]
          .find(item => item.querySelector('strong').textContent === 'Synthetic local recording')
          .querySelector('.recording-actions button:last-child').click();
      })()`);
      await waitFor(async () => (await evaluate(connection,
        "window.syntheticRecordingStore.list().then(rows => rows.length)")) === 1, 'local recording deletion');
      assert.equal(await evaluate(connection,
        "window.syntheticRecordingStore.listCloudJobs().then(rows => rows.length)"), 0);
      await waitFor(() => evaluate(connection,
        "document.querySelectorAll('#localRecordingList .recording-item').length === 1"), 'remaining recovery item');
      await evaluate(connection,
        "document.querySelector('#localRecordingList .recording-actions button:last-child').click()");
      await waitFor(async () => (await evaluate(connection,
        "window.syntheticRecordingStore.list().then(rows => rows.length)")) === 0, 'interrupted recording deletion');
      const upgrade = await evaluate(connection, `(async () => {
        (await window.syntheticRecordingStore.open()).close();
        await new Promise((resolve, reject) => {
          const request = indexedDB.deleteDatabase('SilentNotetakerRecordings');
          request.onsuccess = resolve;
          request.onerror = () => reject(request.error);
          request.onblocked = () => reject(new Error('Synthetic database deletion blocked'));
        });
        await new Promise((resolve, reject) => {
          const request = indexedDB.open('SilentNotetakerRecordings', 1);
          request.onupgradeneeded = () => {
            const db = request.result;
            const records = db.createObjectStore('recordings', { keyPath: 'id' });
            const chunks = db.createObjectStore('chunks', { keyPath: ['recordingId', 'sequence'] });
            chunks.createIndex('recordingId', 'recordingId');
            records.add({ id: 'synthetic-v1', title: 'Synthetic v1', status: 'complete',
              bytes: 9, chunkCount: 1, mimeType: 'audio/webm', durationMs: 100,
              startedAt: 1, review: { transcript: 'Synthetic old review', notes: '' } });
            chunks.add({ recordingId: 'synthetic-v1', sequence: 0, blob: new Blob(['old audio']) });
          };
          request.onerror = () => reject(request.error);
          request.onsuccess = () => { request.result.close(); resolve(); };
        });
        const { RecordingStore } = await import('./apps/web/js/recording-store.js');
        const store = new RecordingStore();
        const { record, blob } = await store.read('synthetic-v1');
        if (record.review.transcript !== 'Synthetic old review' || await blob.text() !== 'old audio' ||
          (await store.listCloudJobs()).length !== 0) {
          throw new Error('Version-one recording was not preserved during queue schema upgrade');
        }
        await store.remove(record.id);
        return { versionOneRecordingPreserved: true };
      })()`);
      console.log(JSON.stringify({ recovered, deleted: true, upgrade }, null, 2));
      console.log('Local record-first smoke passed with browser-generated synthetic audio and no cloud provider.');
    }
    if (appShellSmoke) {
      const appRun = await evaluate(connection, `(async () => {
        if (navigator.onLine) throw new Error('Offline simulation not active');
        if (loadSettings().claudeBridge || app.bridge.connected) throw new Error('Cloud bridge was enabled');
        document.getElementById('meetingTitle').value = 'Synthetic offline session';
        await app.start();
        if (!app.meetingId || !app.tm?.isRecording) throw new Error('App recording did not start');
        document.getElementById('localRecordingStart').click();
        if (window.recordFirstIsBusy()) throw new Error('Local recording started during live transcription');
        sessionStorage.setItem('syntheticSmokeFirstMeeting', String(app.meetingId));
        const track = app.tm.mediaStream.getAudioTracks()[0];
        await new Promise((resolve, reject) => {
          const timer = setInterval(() => {
            if (${whisperWorkerSmoke ? 'window.appSmokeDecoded > 0' : 'window.appSmokeSamples > 0'}) {
              clearInterval(timer); clearTimeout(timeout); resolve();
            }
          }, 20);
          const timeout = setTimeout(() => { clearInterval(timer); reject(new Error('No app synthetic audio result')); }, 12000);
        });
        ${whisperWorkerSmoke ? `
          await new Promise((resolve, reject) => {
            const timer = setInterval(async () => {
              try {
                if ((await storage.meetingDetail(app.meetingId)).chunks.length > 0) {
                  clearInterval(timer); clearTimeout(timeout); resolve();
                }
              } catch (error) { clearInterval(timer); clearTimeout(timeout); reject(error); }
            }, 20);
            const timeout = setTimeout(() => { clearInterval(timer); reject(new Error('Synthetic transcript was not persisted')); }, 12000);
          });
        ` : `
          await app.handleFinal('After a long debate we have decided to ship on Friday.');
        `}
        ${whisperWorkerSmoke ? `
          const remainder = app.tm.whisper._mirror.length % 80000;
          const extra = remainder >= 76000 ? 80000 - remainder + 4000 : 4000;
          app.tm.whisper.feed(new Float32Array(extra).fill(0.5));
        ` : ''}
        await app.stop();
        const detail = await storage.meetingDetail(app.meetingId);
        if (track.readyState !== 'ended' || detail.chunks.length !== ${whisperWorkerSmoke ? 2 : 1} ||
          !detail.notes.some(note => note.category === 'decisions')) {
          throw new Error('Offline app capture, transcript or local note did not persist');
        }
        ${whisperWorkerSmoke ? `
          if (!window.appSmokeTailSamples || window.appSmokeTailSamples >= 80000 ||
            !detail.chunks.some(chunk => chunk.text === 'The synthetic final follow up will be reviewed tomorrow.')) {
            throw new Error('Final partial Whisper chunk was not persisted before stop');
          }
          const firstMeetingId = app.meetingId;
          const firstEngine = app.tm.whisper;
          window.appSmokeSession = 2;
          document.getElementById('meetingTitle').value = 'Synthetic continued session';
          await app.start();
          if (!app.meetingId || app.meetingId === firstMeetingId || app.tm.whisper !== firstEngine ||
            window.appSmokeWorkers !== 1 || !app.tm.isRecording) {
            throw new Error('Continue did not reuse the loaded Whisper engine');
          }
          sessionStorage.setItem('syntheticSmokeContinuedMeeting', String(app.meetingId));
          const resumedTrack = app.tm.mediaStream.getAudioTracks()[0];
          app.tm.whisper.feed(new Float32Array(4000).fill(0.5));
          await app.stop();
          const resumed = await storage.meetingDetail(app.meetingId);
          const firstAfterResume = await storage.meetingDetail(firstMeetingId);
          if (resumedTrack.readyState !== 'ended' || resumed.chunks.length !== 1 ||
            resumed.chunks[0].text !== 'Synthetic second meeting was successfully resumed.' ||
            firstAfterResume.chunks.length !== 2) {
            throw new Error('Continue did not preserve separate synthetic meeting transcripts');
          }
        ` : ''}
        return { offline: !navigator.onLine, samples: window.appSmokeSamples,
          syntheticDecodes: window.appSmokeDecoded || 0,
          tailSamples: window.appSmokeTailSamples || 0,
          continued: ${whisperWorkerSmoke ? 'true' : 'false'},
          trackState: track.readyState, chunks: detail.chunks.length, notes: detail.notes.length };
      })()`);
      console.log(JSON.stringify({ appRun }, null, 2));
      console.log('Offline app-shell smoke passed with synthetic capture and a mocked transcript, not a real ASR model.');
    }
    if (storageSmoke) {
      await connection.send('Network.emulateNetworkConditions', {
        offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
      });
    }
    if (appShellSmoke) {
      await connection.send('Page.reload');
      await waitFor(async () => {
        try {
          const page = await evaluate(connection,
            "({ href: location.href, ready: document.readyState, previousState: 'appSmokeSamples' in window })");
          return page.href === url && page.ready === 'complete' && !page.previousState;
        } catch (error) {
          if (/execution context/i.test(error.message)) return false;
          throw error;
        }
      }, 'app shell smoke page reload');
      const appReload = await evaluate(connection, `(async () => {
        const meetings = await storage.recentMeetings();
        const firstId = Number(sessionStorage.getItem('syntheticSmokeFirstMeeting'));
        const meeting = meetings.find(item => item.id === firstId);
        if (!meeting) throw new Error('Offline meeting was not persisted after reload');
        const detail = await storage.meetingDetail(meeting.id);
        if (detail.chunks.length !== ${whisperWorkerSmoke ? 2 : 1} || detail.chunks[0].text !==
          'After a long debate we have decided to ship on Friday.' ||
          ${whisperWorkerSmoke ? "detail.chunks[1].text !== 'The synthetic final follow up will be reviewed tomorrow.' ||" : ''}
          !detail.notes.some(note => note.category === 'decisions') ||
          detail.meeting.endTime === null) {
          throw new Error('Offline transcript, local note, or stop time was not persisted after reload: ' +
            JSON.stringify({ chunks: detail.chunks, notes: detail.notes, endTime: detail.meeting.endTime }));
        }
        ${whisperWorkerSmoke ? `
          const resumedId = Number(sessionStorage.getItem('syntheticSmokeContinuedMeeting'));
          const resumed = meetings.find(item => item.id === resumedId);
          if (!resumed) throw new Error('Continued meeting was not persisted after reload');
          const continuedDetail = await storage.meetingDetail(resumed.id);
          if (continuedDetail.chunks.length !== 1 ||
            continuedDetail.chunks[0].text !== 'Synthetic second meeting was successfully resumed.') {
            throw new Error('Continued transcript was not persisted after reload');
          }
        ` : ''}
        return { meetingCount: meetings.length, chunks: detail.chunks.length, notes: detail.notes.length };
      })()`);
      console.log(JSON.stringify({ appReload }, null, 2));
    }
    if (storageSmoke && !appShellSmoke) {
      let engines, migration;
      try {
        engines = await evaluate(connection,
          "import(location.origin + '/storage-fixture.js').then(fixture => fixture.runCoreEngines())");
        migration = await evaluate(connection,
          "import(location.origin + '/storage-fixture.js').then(fixture => fixture.runMigration())");
      } catch (error) {
        const stage = await evaluate(connection, 'window.storageSmokeStage || "before fixture"');
        throw new Error(`Storage smoke failed during ${stage}: ${error.message}`, { cause: error });
      }
      await connection.send('Page.reload');
      await waitFor(async () => {
        try {
          const page = await evaluate(connection,
            "({ href: location.href, ready: document.readyState, previousState: 'captureSmoke' in window })");
          return page.href === url && page.ready === 'complete' && !page.previousState;
        } catch (error) {
          if (/execution context/i.test(error.message)) return false;
          throw error;
        }
      }, 'storage smoke page reload');
      const reload = await evaluate(connection,
        "import(location.origin + '/storage-fixture.js').then(fixture => fixture.verifyAfterReload())");
      let directUpgrade;
      try {
        directUpgrade = await evaluate(connection,
          "import(location.origin + '/storage-fixture.js').then(fixture => fixture.runDirectUpgrade())");
      } catch (error) {
        const stage = await evaluate(connection, 'window.storageSmokeStage || "before direct upgrade"');
        throw new Error(`Storage smoke failed during ${stage}: ${error.message}`, { cause: error });
      }
      let fresh;
      try {
        fresh = await evaluate(connection,
          "import(location.origin + '/storage-fixture.js').then(fixture => fixture.runFreshDatabase())");
      } catch (error) {
        const stage = await evaluate(connection, 'window.storageSmokeStage || "before fresh database"');
        throw new Error(`Storage smoke failed during ${stage}: ${error.message}`, { cause: error });
      }
      console.log(JSON.stringify({ engines, migration, reload, directUpgrade, fresh }, null, 2));
      console.log('Synthetic IndexedDB migration, reload, direct upgrade, and fresh database passed.');
    }
    console.log('Browser capture smoke passed with a synthetic microphone; no ASR or real microphone was tested.');
  } finally {
    if (!connection && debugPort) {
      try {
        const version = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json();
        connection = await connect(version.webSocketDebuggerUrl);
      } catch (error) {
        console.warn('Could not reconnect to the test browser for shutdown:', error.message);
      }
    }
    if (connection) {
      await connection.send('Browser.close').catch(error => {
        console.warn('Browser closed before acknowledging shutdown:', error.message);
      });
      connection.close();
    } else if (browserProcess?.pid && browserProcess.exitCode === null) {
      try {
        if (process.platform === 'win32') {
          execFileSync('powershell.exe', [
            '-NoProfile', '-NonInteractive', '-Command',
            `Stop-Process -Id ${browserProcess.pid} -ErrorAction Stop`,
          ], { stdio: 'ignore' });
        } else {
          browserProcess.kill();
        }
      } catch (error) {
        console.warn(`Could not stop test browser process ${browserProcess.pid}: ${error.message}`);
      }
    }
    if (server.listening) {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    try {
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      console.warn(`Could not remove test browser profile ${profile}: ${error.message}`);
    }
  }
}

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  const requests = [];
  let dialog = false;
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.method === 'Network.requestWillBeSent') requests.push(message.params.request.url);
    if (message.method === 'Network.webSocketCreated') requests.push(message.params.url);
    if (message.method === 'Page.javascriptDialogOpening') dialog = true;
    if (message.method === 'Page.javascriptDialogClosed') dialog = false;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  });
  socket.addEventListener('close', () => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Browser connection closed'));
    }
    pending.clear();
  });
  return {
    requests() { return requests.slice(); },
    clearRequests() { requests.length = 0; },
    dialogOpen() { return dialog; },
    send(method, params = {}) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out waiting for ${method}`));
        }, 30_000);
        pending.set(id, { resolve, reject, timer });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    close() { socket.close(); },
  };
}

async function evaluate(connection, expression) {
  const result = await connection.send('Runtime.evaluate', {
    expression, awaitPromise: true, returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  }
  return result.result.value;
}
