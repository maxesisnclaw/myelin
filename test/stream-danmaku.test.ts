import { describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import {
  DanmakuInbox,
  MAX_REPLY_CHARS,
  OP,
  decodePackets,
  encodePacket,
  hostDirectiveOf,
  normalizeReply,
  parseDanmuMsg,
  wbiKeyOf,
  wbiMixinKey,
  wbiSign,
  type DanmakuMessage,
} from "../src/stream/bilibili-danmaku";

function danmu(text: string, uid: number, user: string): unknown {
  return { cmd: "DANMU_MSG:4:0:2:2:2:0", info: [[0, 1, 25], text, [uid, user, 0], [], [10, 0, 1, 0]] };
}

describe("the Bilibili protocol", () => {
  test("WBI signing sorts the parameters, adds wts and hashes the mixin key", () => {
    const mixin = wbiMixinKey("a".repeat(32), "b".repeat(32));
    expect(mixin).toHaveLength(32);
    const signed = wbiSign({ id: 42, type: 0 }, "a".repeat(32), "b".repeat(32), 1_700_000_000);
    expect(signed.wts).toBe(1_700_000_000);
    expect(signed.query.startsWith("id=42&type=0&wts=1700000000&w_rid=")).toBe(true);
    expect(signed.wRid).toMatch(/^[0-9a-f]{32}$/);
    const other = wbiSign({ id: 42, type: 0 }, "a".repeat(32), "b".repeat(32), 1_700_000_001);
    expect(other.wRid).not.toBe(signed.wRid);
    expect(wbiKeyOf("https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png")).toBe("7cd084941338484aae1ad9425b84077c");
  });

  test("the 16-byte frame round-trips, and a zlib group unpacks into its packets", () => {
    const packet = encodePacket(OP.MESSAGE, "hello");
    const decoded = decodePackets(new Uint8Array(packet));
    expect(decoded).toHaveLength(1);
    expect(decoded[0]?.op).toBe(OP.MESSAGE);
    expect(decoded[0]?.body.toString("utf8")).toBe("hello");

    const group = Buffer.concat([encodePacket(OP.MESSAGE, "one"), encodePacket(OP.HEARTBEAT_REPLY, "two")]);
    const frame = encodePacket(OP.MESSAGE, deflateSync(group), 2);
    const unpacked = decodePackets(new Uint8Array(frame));
    expect(unpacked.map((entry) => entry.body.toString("utf8"))).toEqual(["one", "two"]);
  });

  test("a danmaku message is the text, the uid and the nick; empty or other commands are not danmaku", () => {
    expect(parseDanmuMsg(danmu("你在干嘛", 1001, "阿岚"))).toEqual({ uid: 1001, user: "阿岚", text: "你在干嘛" });
    const anonymous = {
      cmd: "DANMU_MSG",
      info: [
        [0, 1, 25, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, { user: { uid: 77, base: { name: "路人" } } }],
        "匿名来说一句",
        [0, ""],
      ],
    };
    expect(parseDanmuMsg(anonymous)).toEqual({ uid: 77, user: "路人", text: "匿名来说一句" });
    expect(parseDanmuMsg(danmu(" ", 1, "x"))).toBeNull();
    expect(parseDanmuMsg({ cmd: "SEND_GIFT", info: [] })).toBeNull();
    expect(parseDanmuMsg(null)).toBeNull();
  });

  test("a host order starts with ! and a reply is cut to 60 characters", () => {
    expect(hostDirectiveOf("! 去楼上看看")).toBe("去楼上看看");
    expect(hostDirectiveOf("！搬东西")).toBe("搬东西");
    expect(hostDirectiveOf("!")).toBeNull();
    expect(hostDirectiveOf("普通弹幕")).toBeNull();
    expect(normalizeReply("好")?.reply).toBe("好");
    const long = normalizeReply({ user: "观众", question: "问", reply: "字".repeat(200) });
    expect(Array.from(long!.reply)).toHaveLength(MAX_REPLY_CHARS);
  });
});

describe("the danmaku inbox", () => {
  test("audience lines wait for L2, in one block, with brackets defanged", () => {
    const wakes: string[] = [];
    const directives: string[] = [];
    const inbox = new DanmakuInbox({
      hostUid: 900001,
      wake: (block) => wakes.push(block),
      directive: (order) => directives.push(order),
      canWake: () => true,
      wakeIntervalMs: 0,
      now: () => 1_000,
    });
    inbox.ingest({ uid: 5, user: "[官方]", text: "往东走 [快]" } satisfies DanmakuMessage);
    expect(wakes).toHaveLength(1);
    const block = inbox.take();
    expect(block).toContain("[DANMAKU]");
    expect(block).toContain("【官方】：往东走 【快】");
    expect(inbox.take()).toBeNull();
    expect(directives).toEqual([]);
  });

  test("the streamer's !order goes straight through as a directive, not into the queue", () => {
    const wakes: string[] = [];
    const directives: string[] = [];
    const inbox = new DanmakuInbox({
      hostUid: 900001,
      wake: (block) => wakes.push(block),
      directive: (order) => directives.push(order),
      canWake: () => true,
      now: () => 2_000,
    });
    inbox.ingest({ uid: 900001, user: "主播", text: "!  先去二楼把绷带拿了" });
    expect(directives).toEqual(["先去二楼把绷带拿了"]);
    expect(wakes).toEqual([]);
    expect(inbox.take()).toBeNull();
  });

  test("one self-started wake per interval, and none while the runtime says it cannot wake", () => {
    const wakes: string[] = [];
    let now = 10_000;
    let canWake = true;
    const inbox = new DanmakuInbox({
      hostUid: null,
      wake: (block) => wakes.push(block),
      directive: () => undefined,
      canWake: () => canWake,
      wakeIntervalMs: 15_000,
      now: () => now,
    });
    inbox.ingest({ uid: 1, user: "甲", text: "一" });
    now += 100;
    inbox.ingest({ uid: 2, user: "乙", text: "二" });
    expect(wakes).toHaveLength(1);

    now += 20_000;
    canWake = false;
    inbox.ingest({ uid: 3, user: "丙", text: "三" });
    expect(wakes).toHaveLength(1);

    canWake = true;
    inbox.tick();
    expect(wakes).toHaveLength(2);
    expect(inbox.take()).toContain("丙");
  });

  test("the reply the model wrote is kept for the screen with its viewer", () => {
    const inbox = new DanmakuInbox({
      hostUid: null,
      wake: () => undefined,
      directive: () => undefined,
      now: () => 5_000,
    });
    expect(inbox.recordReply({ user: "阿岚", question: "在干嘛", reply: "在厨房翻柜子" })).toEqual({
      user: "阿岚",
      question: "在干嘛",
      reply: "在厨房翻柜子",
      at: 5_000,
    });
    expect(inbox.currentReply()?.reply).toBe("在厨房翻柜子");
    expect(inbox.recordReply({ reply: "   " })).toBeNull();
  });
});
