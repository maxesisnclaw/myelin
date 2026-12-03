import { describe, expect, test } from "bun:test";
import {
  LivehimeLink,
  LivehimeMsg,
  LivehimeParser,
  decodePickle,
  encodeFrame,
  encodePickle,
  parseStreamAddr,
  type LivehimeIpc,
  type OutputPort,
} from "../src/stream/livehime-ipc";

describe("the Livehime frame codec", () => {
  test("a Pickle of strings round-trips, padded to four bytes", () => {
    const pickle = encodePickle(["abc", "de"]);
    expect(pickle.readUInt32LE(0)).toBe(pickle.length - 4);
    expect(decodePickle(pickle.subarray(4), 2)).toEqual(["abc", "de"]);
  });

  test("a frame is [size][type][pickle], and the parser reassembles a split stream", () => {
    const frame = encodeFrame(LivehimeMsg.LivehimeStartStreaming, ["rtmp://example/live", "stream-key"]);
    const parser = new LivehimeParser();
    expect(parser.push(frame.subarray(0, 5))).toEqual([]);
    const frames = parser.push(frame.subarray(5));
    expect(frames).toHaveLength(1);
    expect(frames[0]?.type).toBe(LivehimeMsg.LivehimeStartStreaming);
    expect(parseStreamAddr(frames[0]!.pickle)).toEqual({ server: "rtmp://example/live", key: "stream-key" });
  });

  test("an illegal frame size kills the link instead of buffering forever", () => {
    const parser = new LivehimeParser();
    const bad = Buffer.alloc(8);
    bad.writeUInt32LE(0xffffffff, 0);
    expect(() => parser.push(bad)).toThrow(/bad frame size/);
  });
});

interface FakeOutput extends OutputPort {
  active: boolean;
  stopped: number;
  started: number;
}

function fakeOutput(): FakeOutput {
  const output: FakeOutput = {
    enabled: true,
    active: true,
    stopped: 0,
    started: 0,
    status: () => ({ connected: true }),
    async getStreamStatus() {
      return { ok: true, active: output.active, timecode: output.active ? "00:00:10.000" : "00:00:00.000" };
    },
    async setCustomRtmpStream() {
      return { ok: true };
    },
    async startStream() {
      output.started += 1;
      output.active = true;
      return { ok: true };
    },
    async stopStream() {
      output.stopped += 1;
      output.active = false;
      return { ok: true };
    },
  };
  return output;
}

function fakeIpc(): LivehimeIpc {
  return {
    status: () => ({
      enabled: true,
      role: "server" as const,
      connected: true,
      lastAddr: { server: "rtmp://example/live", key: "k" },
      lastError: null,
      lastPingMs: null,
    }),
    requestStreamAddr: async () => ({ ok: true as const, addr: { server: "rtmp://example/live", key: "k" } }),
    onStopRequested: () => () => undefined,
  } as unknown as LivehimeIpc;
}

describe("the Livehime stream link", () => {
  test("a push whose OBS clock stopped is stopped and put back up", async () => {
    let now = 1_000;
    const output = fakeOutput();
    const link = new LivehimeLink({ ipc: fakeIpc(), output, now: () => now, recoverMs: 0, stallMs: 30_000 });
    link.requireStreaming(true);
    link.noteOutput(true, "00:00:10.000");

    now += 10_000;
    link.noteOutput(true, "00:00:10.000"); // frozen clock: the relay behind Livehime is gone
    now += 35_000;
    await link.healthCheck();

    expect(output.stopped).toBe(1);
    expect(output.started).toBe(1);
    expect(output.active).toBe(true);
    expect(link.status().streaming).toBe(true);
  });

  test("a moving clock is left alone, and a host stop request is honoured", async () => {
    let now = 1_000;
    const output = fakeOutput();
    let stopListener: ((addr: { server: string; key: string }) => void) | null = null;
    const ipc = {
      status: fakeIpc().status,
      requestStreamAddr: async () => ({ ok: true as const, addr: { server: "rtmp://example/live", key: "k" } }),
      onStopRequested: (listener: (addr: { server: string; key: string }) => void) => {
        stopListener = listener;
        return () => undefined;
      },
    } as unknown as LivehimeIpc;
    const hostStops: string[] = [];
    const link = new LivehimeLink({
      ipc,
      output,
      now: () => now,
      recoverMs: 0,
      stallMs: 30_000,
      onHostStop: (addr) => hostStops.push(addr.server),
    });
    link.requireStreaming(true);
    await link.ensureStreaming();

    now += 5_000;
    link.noteOutput(true, "00:00:15.000");
    await link.healthCheck();
    expect(output.stopped).toBe(0);

    stopListener!({ server: "rtmp://example/live", key: "k" });
    await new Promise<void>((done) => setTimeout(done, 10));
    expect(output.stopped).toBe(1);
    expect(link.status().streaming).toBe(false);
    expect(hostStops).toEqual(["rtmp://example/live"]);
  });
});
