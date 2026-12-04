export const ROWS = 6;
export const COLS = 8;
export const POINTS = ROWS * COLS;
export const MAX_FRAMES = 36000;
export const CELL_NAMES = Array.from({ length: POINTS }, (_, i) => `r${Math.floor(i / COLS) + 1}c${i % COLS + 1}`);

// One complete frame per line. Never pad missing cells or silently coerce JSON strings.
export function parseFrame(line) {
  const text = line.trim();
  if (!text) return null;
  let values;
  let timestamp = null;
  let temperatureC = null;
  if (text.startsWith('[') || text.startsWith('{')) {
    const data = JSON.parse(text);
    values = Array.isArray(data) ? data : data.pressure;
    if (!Array.isArray(data)) {
      timestamp = data.timestamp ?? null;
      temperatureC = data.temperatureC ?? null;
      if (timestamp !== null && (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp < 0)) {
        throw new Error('timestamp must be a nonnegative number in milliseconds.');
      }
      if (temperatureC !== null && (typeof temperatureC !== 'number' || !Number.isFinite(temperatureC))) {
        throw new Error('temperatureC must be a number.');
      }
    }
    if (Array.isArray(values) && values.some(Array.isArray)) {
      if (values.length !== ROWS || values.some(row => !Array.isArray(row) || row.length !== COLS)) {
        throw new Error('The matrix must have exactly 6 rows and 8 columns.');
      }
      values = values.flat();
    }
  } else {
    const fields = text.split(',');
    if (fields.some(field => !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(field.trim()))) {
      throw new Error('CSV frames must contain only numbers separated by commas.');
    }
    values = fields.map(Number);
  }
  if (!Array.isArray(values) || values.length !== POINTS) {
    throw new Error(`Expected 48 readings; received ${Array.isArray(values) ? values.length : 0}.`);
  }
  if (values.some(value => typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 65535)) {
    throw new Error('Readings must be finite numbers from 0 to 65535.');
  }
  return { values: values.slice(), timestamp, temperatureC };
}

export function relativeValues(values, baseline) {
  return values.map((value, i) => baseline ? Math.max(0, value - baseline[i]) : value);
}

// Recover at the next newline after an overlong line; never parse its trailing fragment.
export class LineBuffer {
  constructor(onLine, onOverflow, limit = 8192) {
    this.onLine = onLine;
    this.onOverflow = onOverflow;
    this.limit = limit;
    this.pending = '';
    this.dropping = false;
  }

  push(text) {
    const parts = text.split('\n');
    parts.forEach((part, i) => {
      if (!this.dropping) {
        if (this.pending.length + part.length > this.limit) {
          this.pending = '';
          this.dropping = true;
          this.onOverflow();
        } else {
          this.pending += part;
        }
      }
      if (i < parts.length - 1) {
        if (!this.dropping) this.onLine(this.pending.replace(/\r$/, ''));
        this.pending = '';
        this.dropping = false;
      }
    });
  }
}

export function recordingCSV(samples, baseline) {
  const header = ['received_at', 'elapsed_ms', 'device_timestamp_ms', 'source', 'temperature_c', 'baseline_applied',
    ...CELL_NAMES.map(name => `${name}_raw`), ...CELL_NAMES.map(name => `${name}_baseline`), ...CELL_NAMES.map(name => `${name}_relative`)];
  const lines = [header.join(',')];
  for (const sample of samples) {
    // All strings are generated internally; all device values are validated numbers.
    lines.push([sample.receivedAt, sample.elapsedMs, sample.frame.timestamp ?? '', sample.source,
      sample.frame.temperatureC ?? '', baseline ? 1 : 0, ...sample.frame.values,
      ...(baseline || Array(POINTS).fill(0)), ...relativeValues(sample.frame.values, baseline)].join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
