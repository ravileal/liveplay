export class RecordingObserver {
  constructor() {
    this.entries = [];
  }

  record(entry) {
    this.entries.push(entry);
    return entry;
  }

  clear() {
    this.entries.length = 0;
  }

  get size() {
    return this.entries.length;
  }
}
