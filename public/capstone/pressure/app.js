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
let recordMessage = 'No recording.';
const tableCells = [];
let history = [], smooth = null, corrected = null, calibration = null, capture = null, training = null;
let calibrationMessage = '';
const mean = frames => Array.from({length: POINTS}, (_, i) => frames.reduce((a, f) => a + f[i], 0) / frames.length);
const norm = v => Math.hypot(...v);
function loadCalibration() {
  try {
    const c = JSON.parse(localStorage.getItem('pressure-cal-v1'));
    if (c?.patterns?.length === POINTS && c.patterns.every(p => p.length === POINTS && p.every(Number.isFinite)) && c.zero?.length === POINTS && c.zero.every(Number.isFinite)) return c;
  } catch {}
  return null;
}
calibration = loadCalibration();
function cellName(i) { return 'R' + (Math.floor(i / COLS)+1) + 'C' + (i % COLS + 1); }
function estimate(v) {
  if (!calibration) return v;
  const patterns = calibration.patterns;
  const residual = v.slice(), weights = Array(POINTS).fill(0);
  // Nonnegative coordinate descent with mild regularization.
  for (let pass=0; pass<12; pass++) {
    for (let i=0; i<POINTS; i++) {
      const p=patterns[i];
      let dot=0, energy=0;
      for(let j=0;j<POINTS;j++){dot+=p[j]*residual[j];energy+=p[j]*p[j];}
      if(energy<1) continue;
      const next=Math.max(0,weights[i]+(dot-0.015*energy*weights[i])/(1.015*energy));
      const delta=next-weights[i]; weights[i]=next;
      for(let j=0;j<POINTS;j++) residual[j]-=delta*p[j];
    }
  }
  return weights.map((w,i)=>w*Math.max(...patterns[i]));
}
function calibrationQuality(patterns) {
  let worst=0, ambiguous=0;
  const lengths=patterns.map(norm);
  for(let i=0;i<POINTS;i++){
    let max=0;
    for(let j=0;j<POINTS;j++) if(i!==j){
      const dot=patterns[i].reduce((a,x,k)=>a+x*patterns[j][k],0);
      max=Math.max(max,dot/(lengths[i]*lengths[j]));
    }
    if(max>0.98) ambiguous++;
    worst=Math.max(worst,max);
  }
  return {worst,ambiguous};
}
function calibrationUI(){
  const active=!!training;
  $('cal-start').disabled=!fresh()||mode!=='usb'||recording||active;
  $('cal-capture').disabled=!active||!!capture||!fresh();
  $('cal-cancel').disabled=!active;
  $('cal-clear').disabled=!calibration||active||recording;
  $('view').disabled=recording||active;
  $('noise').disabled=recording;
  $('smoothing').disabled=recording;
  $('cal-capture').textContent=training?.index===-1?'Capture unloaded':'Capture '+cellName(training?.index??0);
  $('cal-status').textContent=calibrationMessage || (calibration ? 'Calibration saved · '+calibration.quality.ambiguous+' / 48 ambiguous cells' : 'Not calibrated');
}
function cancelTraining(){ training=null; capture=null; dirty=true; calibrationUI(); }
function processCapture(frame) {
  if(!capture) return;
  capture.push(frame.values.slice());
  if(capture.length<15) return;
  const avg=mean(capture); capture=null;
  if(training.index===-1){
    training.zero=avg; training.index=0;
  }else{
    const p=avg.map((x,i)=>Math.max(0,x-training.zero[i]));
    if(Math.max(...p)<10){calibrationMessage='Weak signal · retry '+cellName(training.index);return;}
    training.patterns.push(p);training.index++;
  }
  if(training.index===POINTS){
    const quality=calibrationQuality(training.patterns);
    calibration={zero:training.zero,patterns:training.patterns,quality};
    baseline=training.zero.slice(); smooth=null;
    try{localStorage.setItem('pressure-cal-v1',JSON.stringify(calibration));}catch{}
    calibrationMessage='Calibration complete · '+quality.ambiguous+' / 48 ambiguous cells';
    training=null; $('view').value='corrected';
  }else calibrationMessage='Press '+cellName(training.index)+' · '+(training.index+1)+' / 48';
  dirty=true;
}
$('cal-start').onclick=()=>{if(!fresh()||mode!=='usb'||recording)return;training={index:-1,patterns:[],zero:null};calibrationMessage='Unloaded sensor';dirty=true;calibrationUI();};
$('cal-capture').onclick=()=>{if(training&&!capture&&fresh()){capture=[];calibrationMessage='Sampling…';calibrationUI();}};
$('cal-cancel').onclick=()=>{calibrationMessage='Calibration cancelled';cancelTraining();};
$('cal-clear').onclick=()=>{if(recording||training)return;calibration=null;try{localStorage.removeItem('pressure-cal-v1');}catch{} calibrationMessage='Calibration cleared';dirty=true;};
for(const id of ['view','noise','smoothing']) $(''+id).onchange=()=>{dirty=true;smooth=null;};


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
  calibrationUI();
  $('zero').disabled = !fresh() || recording || !!training;
  $('reset').disabled = !baseline || recording || !!training;
  $('record').disabled = !recording && (!fresh() || samples.length > 0 || !!training);
  $('record').textContent = recording ? 'Stop recording' : 'Start recording';
  $('download').disabled = recording || !samples.length;
  $('clear').disabled = recording || !samples.length;
}

function resetInput() {
  latest = null;
  lastSource = null;
  baseline = null;
  history = []; smooth = null; corrected = null; cancelTraining();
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
  history.push(frame.values.slice()); if(history.length>20)history.shift();
  processCapture(frame);
  const v=relativeValues(frame.values,baseline || (source==='usb'?calibration?.zero:null));
  const cutoff=Number($('noise').value);
  const filtered=v.map(x=>x<cutoff?0:x);
  const alpha=1-Number($('smoothing').value);
  smooth=smooth?smooth.map((x,i)=>x+alpha*(filtered[i]-x)):filtered;
  corrected=source==='usb'&&calibration?estimate(smooth):smooth.slice();
  dirty = true;
  if (recording) {
    samples.push({ frame, corrected: corrected?.slice(), source, receivedAt: new Date().toISOString(), elapsedMs: Math.round(now - recordStart) });
    if (samples.length >= MAX_FRAMES) stopRecording('Frame limit reached.');
  }
}

function reject(message) {
  rejected += 1;
  dirty = true;
  error(`Skipped frame: ${message}`);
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
      error(`USB: ${cause.message}`);
    }
  } finally {
    stopRecording('Connection ended.');
    connection = null;
    mode = 'idle';
    cancelTraining();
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
  baseline = mean(history);
  smooth = null;
  dirty = true;
  updateControls();
});
$('reset').addEventListener('click', () => {
  if (recording) return;
  baseline = null;
  smooth = null;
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
  recordBaseline = (baseline || (lastSource==='usb'?calibration?.zero:null))?.slice() ?? null;
  recordStart = performance.now();
  recording = true;
  updateControls();
});
$('download').addEventListener('click', () => {
  if (recording || !samples.length) return;
  const lines=recordingCSV(samples, recordBaseline).trimEnd().split('\r\n');
  lines[0]+=','+Array.from({length:POINTS},(_,i)=>cellName(i).toLowerCase()+'_estimate').join(',');
  for(let i=0;i<samples.length;i++)lines[i+1]+=','+(samples[i].corrected||Array(POINTS).fill('')).join(',');
  downloadCSV(lines.join('\r\n')+'\r\n', `pressure-${samples[0].source}-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`);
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
  const view=$('view').value;
  const values=latest?(view==='raw'?latest.values:view==='corrected'?(corrected||latest.values):relativeValues(latest.values,baseline || (lastSource==='usb'?calibration?.zero:null))):Array(POINTS).fill(null);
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
    context.strokeStyle = training?.index===i ? '#0055ff' : '#777';
    context.lineWidth = training?.index===i ? 3 : 1;
    context.strokeRect(x, y, 35, 36);
    context.fillStyle = '#000';
    const label = value === null ? '—' : String(Math.round(value));
    context.fillText(label, x + 17.5, y + 18, 34);
    tableCells[i].textContent = value === null ? '—' : String(Number(value.toFixed(3)));
  });
  $('baseline').textContent = view==='raw'?'Raw ADC':view==='corrected'?(calibration&&lastSource==='usb'?'Estimated relative signal · '+calibration.quality.ambiguous+' ambiguous cells':'Filtered signal · no calibration'):'Baseline-relative ADC';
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
  else if (mode === 'connecting') status = 'Connecting…';
  else if (mode === 'disconnecting') status = 'Closing USB connection…';
  else if (mode === 'usb') status = fresh() ? 'USB connected' : latest ? 'No data · last frame' : 'USB connected · waiting for data';
  else if (latest) status = lastSource === 'demo' ? 'Stopped. Last frame is DEMO data, not prototype measurements.' : 'Disconnected. Showing the last USB frame.';
  else status = supportsSerial ? 'Disconnected.' : 'USB unavailable.';
  if (status !== lastStatus) { $('status').textContent = status; lastStatus = status; }
  if (recording && latest && now - lastReceived >= 3000) stopRecording('No valid data for 3 seconds.');
  if(training && !fresh()) { calibrationMessage='Calibration interrupted'; cancelTraining(); }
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
