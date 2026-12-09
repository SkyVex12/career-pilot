// Only the native CoRuby process renders the transferred PCM. Untouched output buffers
// render silence in the WebView. The context downmixes and resamples to 24 kHz.
class HelperPcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Int16Array(960);
    this.offset = 0;
  }
  process(inputs) {
    for (const sample of inputs[0]?.[0] ?? []) {
      this.buffer[this.offset++] = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
      if (this.offset === this.buffer.length) {
        this.port.postMessage(this.buffer, [this.buffer.buffer]);
        this.buffer = new Int16Array(960);
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("coruby-helper-pcm", HelperPcm);
