/**
 * A stand-in for the relay, in place of the WebSocket class: it accepts every
 * hello unless told otherwise, and records what clients send.
 */
export class FakeRelay {
  /** The newest connection, and all of them in order. */
  static last;
  static all = [];
  /** What to do with a hello: the frames to answer with, or null to say nothing. */
  static answer = (relay) => [ready(relay)];
  /** False: connections don't open at all. */
  static reachable = true;

  static reset() {
    FakeRelay.all = [];
    FakeRelay.answer = (relay) => [ready(relay)];
    FakeRelay.reachable = true;
  }

  readyState = 0;
  bufferedAmount = 0;
  received = [];
  closed = false;

  constructor(url) {
    this.url = url;
    this.n = FakeRelay.all.push(this);
    FakeRelay.last = this;
    setTimeout(() => {
      if (!FakeRelay.reachable) return this.drop();
      if (this.readyState !== 0) return;
      this.readyState = 1;
      this.onopen?.({});
    }, 0);
  }

  /** From the client. */
  send(json) {
    const frame = JSON.parse(json);
    this.received.push(frame);
    if (frame.t !== "hello") return;
    this.hello = frame;
    for (const answer of FakeRelay.answer(this) ?? []) this.push(answer);
  }

  close() {
    this.closed = true;
    this.drop();
  }

  /** To the client. */
  push(frame) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  /** The connection is gone, as a network failure or the relay closing it. */
  drop() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    setTimeout(() => this.onclose?.({}), 0);
  }

  get messages() {
    return this.received.filter((f) => f.t === "data");
  }
}

export const ready = (relay, extra = {}) => ({
  t: "ready",
  room: "room_1",
  identity: "cam",
  can: ["video.publish", "audio.publish", "data.publish"],
  paused: null,
  participants: [],
  ticket: `ticket_${relay.n}`,
  ...extra,
});
