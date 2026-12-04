/**
 * Copyright 2019 Google LLC
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy at https://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * Adapted from GoogleChromeLabs/serial-terminal, src/index.ts:
 * https://github.com/GoogleChromeLabs/serial-terminal/blob/7635752e35f37711a22b6ff022ebbdc3e6b6ea1e/src/index.ts
 * Changes: extracted the read/cancel/release/close lifecycle into a class;
 * removed terminal, polyfill and write controls; added incremental decoding,
 * frame callbacks and an awaited cleanup path. See notes.html and LICENSE-Apache-2.0.txt.
 */
export class SerialConnection {
  constructor(port, onText) {
    this.port = port;
    this.onText = onText;
    this.reader = null;
    this.stopping = false;
    this.done = null;
  }

  start() {
    this.done = this.read();
    return this.done;
  }

  async read() {
    const decoder = new TextDecoder();
    try {
      this.reader = this.port.readable.getReader();
      while (!this.stopping) {
        const { value, done } = await this.reader.read();
        if (done) break;
        this.onText(decoder.decode(value, { stream: true }));
      }
    } finally {
      this.reader?.releaseLock();
      this.reader = null;
      await this.port.close();
    }
  }

  async stop() {
    this.stopping = true;
    try {
      await this.reader?.cancel();
    } finally {
      await this.done;
    }
  }
}

/**
 * Adapted from downloadTerminalContents() in the same Apache-2.0 source above.
 * Changes: CSV MIME type, caller-supplied contents/name, appended temporary link,
 * and delayed URL revocation to release the download's memory.
 */
export function downloadCSV(contents, filename) {
  const url = URL.createObjectURL(new Blob([contents], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
