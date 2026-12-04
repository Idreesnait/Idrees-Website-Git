import test from 'node:test';
import assert from 'node:assert/strict';
import { parseFrame, relativeValues, LineBuffer, recordingCSV, CELL_NAMES } from '../public/capstone/pressure/data.js';
import { SerialConnection } from '../public/capstone/pressure/serial.js';

const values = Array.from({ length: 48 }, (_, i) => i + 1);
const csv = values.join(',');
const matrix = Array.from({ length: 6 }, (_, i) => values.slice(i * 8, i * 8 + 8));

test('CSV and JSON formats preserve all 48 row-major positions', () => {
  for (const input of [csv, JSON.stringify(values), JSON.stringify(matrix), JSON.stringify({ pressure: matrix, timestamp: 500, temperatureC: 23.5 })]) {
    assert.deepEqual(parseFrame(input).values, values);
  }
  assert.equal(CELL_NAMES[7], 'r1c8');
  assert.equal(CELL_NAMES[8], 'r2c1');
  assert.equal(CELL_NAMES[47], 'r6c8');
  assert.equal(parseFrame(JSON.stringify({ pressure: matrix, timestamp: 0 })).timestamp, 0);
});

test('invalid dimensions and nonnumeric or out-of-range readings are rejected', () => {
  for (const input of [values.slice(1).join(','), [...values, 49].join(','), csv.replace('1,', ',')]) assert.throws(() => parseFrame(input));
  for (const invalid of [null, '', '1', true, -1, 65536]) {
    assert.throws(() => parseFrame(JSON.stringify([invalid, ...values.slice(1)])));
  }
  for (const input of ['NaN,' + values.slice(1), 'Infinity,' + values.slice(1), '0x10,' + values.slice(1), 'booting...', '{}', '{']) assert.throws(() => parseFrame(input));
  assert.throws(() => parseFrame(JSON.stringify(Array.from({ length: 8 }, (_, i) => values.slice(i * 6, i * 6 + 6)))));
  assert.throws(() => parseFrame(JSON.stringify([values.slice(0, 7), ...matrix.slice(1), [8]])));
  assert.equal(parseFrame(' \r\n'), null);
});

test('optional device timestamps and temperature are validated without inventing values', () => {
  assert.equal(parseFrame(csv).temperatureC, null);
  assert.equal(parseFrame(csv).timestamp, null);
  for (const timestamp of ['123', -1, {}]) assert.throws(() => parseFrame(JSON.stringify({ pressure: values, timestamp })));
  assert.throws(() => parseFrame(JSON.stringify({ pressure: values, temperatureC: 'hot' })));
  assert.equal(parseFrame(JSON.stringify({ pressure: values, temperatureC: 0 })).temperatureC, 0);
});

test('arbitrary chunk boundaries, multiple frames and CRLF preserve complete frames only', () => {
  const text = csv + '\r\n' + JSON.stringify({ pressure: matrix }) + '\n' + csv.slice(0, 20);
  for (let size = 1; size <= 50; size++) {
    const frames = [];
    const buffer = new LineBuffer(line => frames.push(parseFrame(line)), () => assert.fail('unexpected overflow'));
    for (let i = 0; i < text.length; i += size) buffer.push(text.slice(i, i + size));
    assert.equal(frames.length, 2);
    assert.deepEqual(frames.map(frame => frame.values), [values, values]);
  }
});

test('oversized lines are discarded through their newline, then recover cleanly', () => {
  const lines = [];
  let overflow = 0;
  const buffer = new LineBuffer(line => lines.push(line), () => overflow++, 150);
  buffer.push('x'.repeat(151));
  buffer.push(csv); // This valid-looking suffix must NOT be accepted.
  buffer.push('\n' + csv + '\n');
  assert.equal(overflow, 1);
  assert.deepEqual(lines, [csv]);
});

test('baseline subtraction never mutates raw values and clips only relative negatives', () => {
  const raw = Object.freeze(values.slice());
  const baseline = Array(48).fill(20);
  const relative = relativeValues(raw, baseline);
  assert.equal(relative[0], 0);
  assert.equal(relative[47], 28);
  assert.deepEqual(raw, values);
  assert.deepEqual(relativeValues(raw, null), values);
});

test('CSV preserves raw readings, original baseline, timing and demo provenance', () => {
  const baseline = Array(48).fill(20);
  const frame = parseFrame(JSON.stringify({ pressure: matrix, timestamp: 750, temperatureC: 24.5 }));
  const output = recordingCSV([{ frame, source: 'demo', receivedAt: '2026-12-03T12:00:00.000Z', elapsedMs: 123 }], baseline);
  const [header, row] = output.trim().split('\r\n').map(line => line.split(','));
  assert.equal(header.length, 150);
  assert.equal(row.length, header.length);
  const fields = Object.fromEntries(header.map((key, i) => [key, row[i]]));
  assert.equal(fields.source, 'demo');
  assert.equal(fields.elapsed_ms, '123');
  assert.equal(fields.device_timestamp_ms, '750');
  assert.equal(fields.temperature_c, '24.5');
  assert.equal(fields.baseline_applied, '1');
  assert.equal(fields.r1c1_raw, '1');
  assert.equal(fields.r1c1_baseline, '20');
  assert.equal(fields.r1c1_relative, '0');
  assert.equal(fields.r6c8_raw, '48');
  assert.equal(fields.r6c8_relative, '28');
});

test('CSV without device metadata leaves missing measurements blank', () => {
  const output = recordingCSV([{ frame: parseFrame(csv), source: 'usb', receivedAt: '2026-12-03T12:00:00.000Z', elapsedMs: 0 }], null);
  const [header, row] = output.trim().split('\r\n').map(line => line.split(','));
  const fields = Object.fromEntries(header.map((key, i) => [key, row[i]]));
  assert.equal(fields.device_timestamp_ms, '');
  assert.equal(fields.temperature_c, '');
  assert.equal(fields.baseline_applied, '0');
  assert.equal(fields.r6c8_baseline, '0');
  assert.equal(fields.r6c8_relative, '48');
});

function fakePort() {
  let controller;
  let closes = 0;
  const readable = new ReadableStream({ start(value) { controller = value; } });
  return {
    readable,
    async close() { assert.equal(readable.locked, false, 'release reader before closing'); closes++; },
    send(text) { controller.enqueue(new TextEncoder().encode(text)); },
    unplug() { controller.error(new Error('Device lost')); },
    end() { controller.close(); },
    get closes() { return closes; },
  };
}

test('serial stop cancels a pending read and releases the port for a new connection', async () => {
  for (let attempt = 0; attempt < 2; attempt++) {
    const port = fakePort();
    const frames = [];
    const buffer = new LineBuffer(line => frames.push(parseFrame(line)), () => assert.fail());
    const connection = new SerialConnection(port, text => buffer.push(text));
    connection.start();
    port.send(csv.slice(0, 15));
    port.send(csv.slice(15) + '\n');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(frames[0].values, values);
    await connection.stop();
    assert.equal(port.closes, 1);
    assert.equal(port.readable.locked, false);
  }
});

test('serial device loss releases locks and propagates an error', async () => {
  const port = fakePort();
  const connection = new SerialConnection(port, () => {});
  const done = connection.start();
  port.unplug();
  await assert.rejects(done, /Device lost/);
  assert.equal(port.closes, 1);
  assert.equal(port.readable.locked, false);
});

test('serial end does not turn a partial final line into a sensor frame', async () => {
  const port = fakePort();
  const frames = [];
  const buffer = new LineBuffer(line => frames.push(parseFrame(line)), () => assert.fail());
  const connection = new SerialConnection(port, text => buffer.push(text));
  const done = connection.start();
  port.send(csv + '\n' + csv); // Second frame has no terminating newline.
  port.end();
  await done;
  assert.equal(frames.length, 1);
  assert.equal(port.closes, 1);
});
