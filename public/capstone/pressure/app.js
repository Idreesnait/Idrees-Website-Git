import { ROWS, COLS, POINTS, MAX_FRAMES, parseFrame, relativeValues, LineBuffer, recordingCSV } from './data.js';
import { SerialConnection, downloadCSV } from './serial.js';

const $ = id => document.getElementById(id);
const context = $('grid').getContext('2d');
const supportsSerial = 'serial' in navigator && window.isSecureContext;
let connection = null;
let demoTimer = null;
let mode = 'idle';
let latest = null;
let lastSource = null;
let lastReceived = 0;
let baseline = null;
let frames = 0;
let rejected = 0;
let recording = false;
let samples = [];
let recordBaseline = null;
let recordStart = 0;
let scale = 1023;
let dirty = true;
let lastPaint = 0;
let lastStatus = '';
let recordMessage = 'No recording. Data stays in this tab until downloaded.';
const tableCells = [];

function error(message = '') {
  $('error').textContent = message;
  $('error').hidden = !message;
}

function fresh() {
  return latest && (mode === 'usb' || mode === 'demo') && performance.now() - lastReceived < 3000;
}

function updateControls() {
  const idle = mode === 'idle';
  $('connect').disabled = !idle || !supportsSerial;
  $('demo').disabled = !idle;
  $('baud').disabled = !idle;
  $('stop').disabled = mode !== 'usb' && mode !== 'demo';
  $('zero').disabled = !fresh() || recording;
  $('reset').disabled = !baseline || recording;
  $('record').disabled = !recording && (!fresh() || samples.length > 0);
  $('record').textContent = recording ? 'Stop recording' : 'Start recording';
  $('download').disabled = recording || !samples.length;
  $('clear').disabled = recording || !samples.length;
}

function resetInput() {
  latest = null;
  lastSource = null;
  baseline = null;
  frames = 0;
  rejected = 0;
  dirty = true;
  error();
}

function stopRecording(message = 'Recording stopped.') {
  if (!recording) return;
  recording = false;
  recordMessage = `${message} ${samples.length} frames. Download CSV, then clear to start another recording.`;
  updateControls();
}

function accept(frame, source) {
  const now = performance.now();
  latest = frame;
  lastSource = source;
  lastReceived = now;
  frames += 1;
  dirty = true;
  if (recording) {
    samples.push({ frame, source, receivedAt: new Date().toISOString(), elapsedMs: Math.round(now - recordStart) });
    if (samples.length >= MAX_FRAMES) stopRecording('Frame limit reached.');
  }
}

function reject(message) {
  rejected += 1;
  dirty = true;
  error(`Skipped a frame: ${message}`);
}

$('connect').addEventListener('click', async () => {
  if (mode !== 'idle') return;
  mode = 'connecting';
  updateControls();
  error();
  let session;
  try {
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate: Number($('baud').value) });
    resetInput();
    const buffer = new LineBuffer(line => {
      try {
        const frame = parseFrame(line);
        if (frame) accept(frame, 'usb');
      } catch (cause) {
        reject(cause.message);
      }
    }, () => reject('Line exceeded 8192 characters. Check baud rate and newline output.'));
    session = new SerialConnection(port, text => buffer.push(text));
    connection = session;
    mode = 'usb';
    updateControls();
    await session.start();
  } catch (cause) {
    if (cause.name !== 'NotFoundError' && !session?.stopping) {
      error(`USB connection ended: ${cause.message}. Close Serial Monitor, check the cable and baud rate, then reconnect.`);
    }
  } finally {
    stopRecording('Connection ended.');
    connection = null;
    mode = 'idle';
    dirty = true;
    updateControls();
  }
});

$('demo').addEventListener('click', () => {
  if (mode !== 'idle') return;
  resetInput();
  mode = 'demo';
  const started = performance.now();
  const tick = () => {
    const seconds = (performance.now() - started) / 1000;
    const x = 3.5 + 2.3 * Math.sin(seconds);
    const y = 2.5 + 1.5 * Math.cos(seconds * 0.7);
    const values = Array.from({ length: POINTS }, (_, i) => {
      const distance = (i % COLS - x) ** 2 + (Math.floor(i / COLS) - y) ** 2;
      return Math.round(30 + 850 * Math.exp(-distance / 2.5));
    });
    accept({ values, timestamp: Math.round(seconds * 1000), temperatureC: null }, 'demo');
  };
  tick();
  demoTimer = setInterval(tick, 100);
  updateControls();
});

$('stop').addEventListener('click', async () => {
  stopRecording();
  if (demoTimer !== null) {
    clearInterval(demoTimer);
    demoTimer = null;
    mode = 'idle';
  } else if (connection) {
    mode = 'disconnecting';
    updateControls();
    try { await connection.stop(); } catch (cause) { error(`Connection closed: ${cause.message}`); }
  }
  dirty = true;
  updateControls();
});

$('zero').addEventListener('click', () => {
  if (!fresh() || recording) return;
  baseline = latest.values.slice();
  dirty = true;
  updateControls();
});
$('reset').addEventListener('click', () => {
  if (recording) return;
  baseline = null;
  dirty = true;
  updateControls();
});
$('scale').addEventListener('change', () => {
  if (!$('scale').checkValidity() || !$('scale').value) {
    $('scale').reportValidity();
    $('scale').value = scale;
    return;
  }
  scale = Number($('scale').value);
  dirty = true;
});
$('record').addEventListener('click', () => {
  if (recording) { stopRecording(); return; }
  if (!fresh() || samples.length) return;
  recordBaseline = baseline?.slice() ?? null;
  recordStart = performance.now();
  recording = true;
  updateControls();
});
$('download').addEventListener('click', () => {
  if (recording || !samples.length) return;
  downloadCSV(recordingCSV(samples, recordBaseline), `pressure-${samples[0].source}-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`);
});
$('clear').addEventListener('click', () => {
  if (recording || !samples.length) return;
  if (!window.confirm('Clear the recorded frames? Download CSV first if you need to keep them.')) return;
  samples = [];
  recordBaseline = null;
  recordMessage = 'Recording cleared.';
  updateControls();
});

// Build once, update only text/paint. Canvas and HTML table both use row-major order.
const header = $('values').createTHead().insertRow();
for (let column = 0; column <= COLS; column++) {
  const th = document.createElement('th');
  th.scope = 'col';
  th.textContent = column ? `C${column}` : 'Row';
  header.appendChild(th);
}
const body = $('values').createTBody();
for (let row = 0; row < ROWS; row++) {
  const tr = body.insertRow();
  const th = document.createElement('th');
  th.scope = 'row';
  th.textContent = `R${row + 1}`;
  tr.appendChild(th);
  for (let col = 0; col < COLS; col++) tableCells.push(tr.insertCell());
}

function draw() {
  const values = latest ? relativeValues(latest.values, baseline) : Array(POINTS).fill(null);
  context.clearRect(0, 0, 320, 256);
  context.font = '14px sans-serif';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.fillStyle = '#000';
  for (let column = 0; column < COLS; column++) context.fillText(`C${column + 1}`, 40 + column * 37, 10);
  for (let row = 0; row < ROWS; row++) context.fillText(`R${row + 1}`, 10, 40 + row * 38);
  values.forEach((value, i) => {
    const x = 22 + (i % COLS) * 37;
    const y = 22 + Math.floor(i / COLS) * 38;
    const ratio = value === null ? 0 : Math.min(1, value / scale);
    const greenBlue = Math.round(255 - ratio * 170);
    context.fillStyle = value === null ? '#eee' : `rgb(255,${greenBlue},${greenBlue})`;
    context.fillRect(x, y, 35, 36);
    context.strokeStyle = '#777';
    context.strokeRect(x, y, 35, 36);
    context.fillStyle = '#000';
    const label = value === null ? '—' : String(Math.round(value));
    context.fillText(label, x + 17.5, y + 18, 34);
    tableCells[i].textContent = value === null ? '—' : String(Number(value.toFixed(3)));
  });
  $('baseline').textContent = baseline ? 'Showing change above the unloaded baseline. Negative changes display as 0.' : 'Showing raw readings. Remove all load before zeroing.';
  if (latest) {
    const maximum = Math.max(...values);
    const peak = values.indexOf(maximum);
    const average = values.reduce((sum, value) => sum + value, 0) / POINTS;
    $('stats').textContent = `Average: ${average.toFixed(1)} | Maximum: ${maximum.toFixed(1)} at R${Math.floor(peak / COLS) + 1}C${peak % COLS + 1} | ${frames} frames | ${rejected} skipped`;
  } else $('stats').textContent = 'Waiting for a complete frame.';
  $('temperature').hidden = latest?.temperatureC == null;
  $('temperature').textContent = latest?.temperatureC == null ? '' : `Temperature: ${latest.temperatureC} °C (separate sensor reading).`;
}

function refresh() {
  const now = performance.now();
  let status;
  if (mode === 'demo') status = 'DEMO — generated data, not prototype measurements.';
  else if (mode === 'connecting') status = 'Choose a serial port to connect.';
  else if (mode === 'disconnecting') status = 'Closing USB connection…';
  else if (mode === 'usb') status = fresh() ? 'USB connected — receiving readings.' : latest ? 'No valid frame for 3 seconds. Last readings are frozen. Check the device output.' : 'USB connected — waiting for 48 readings per line. Check baud rate and Arduino output.';
  else if (latest) status = lastSource === 'demo' ? 'Stopped. Last frame is DEMO data, not prototype measurements.' : 'Disconnected. Showing the last USB frame.';
  else status = supportsSerial ? 'Disconnected. Connect USB or start demo.' : 'USB needs desktop Chrome or Edge on HTTPS or localhost. Demo still works.';
  if (status !== lastStatus) { $('status').textContent = status; lastStatus = status; }
  if (recording && latest && now - lastReceived >= 3000) stopRecording('No valid data for 3 seconds.');
  if (dirty && now - lastPaint >= 100) { draw(); dirty = false; lastPaint = now; }
  $('record-status').textContent = recording ? `Recording ${mode === 'demo' ? 'DEMO' : 'USB'}: ${samples.length} frames / ${MAX_FRAMES}. Baseline is locked until recording stops.` : recordMessage;
  updateControls();
}

window.addEventListener('beforeunload', event => {
  if (!recording && !samples.length) return;
  event.preventDefault();
  event.returnValue = '';
});
window.addEventListener('pagehide', () => {
  clearInterval(demoTimer);
  demoTimer = null;
  if (mode === 'demo') mode = 'idle';
  stopRecording('Page left.');
  connection?.stop().catch(() => {});
});
draw();
refresh();
setInterval(refresh, 100);
