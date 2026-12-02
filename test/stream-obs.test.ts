import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  ObsController,
  loadObsConfig,
  obsAuthString,
  sceneKindFor,
  sceneNameFor,
  type SocketLike,
} from "../src/stream/obs-controller";

const CONFIG = { url: "ws://127.0.0.1:4455", password: "pw", sceneAi: "PZ-AI-Live", sceneStandby: "PZ-Standby" };

interface SentRequest {
  type: string;
  data: Record<string, unknown>;
  ok: boolean;
}

class FakeSocket implements SocketLike {
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: Array<{ op: number; d: Record<string, any> }> = [];
  readonly requests: SentRequest[] = [];
  currentScene = "PZ-Standby";
  screenshot: string | null = null;

  send(raw: string): void {
    const message = JSON.parse(raw) as { op: number; d: Record<string, any> };
    this.sent.push(message);
    if (message.op === 6) this.handleRequest(message.d);
  }

  close(): void {
    this.onclose?.({});
  }

  private handleRequest(d: Record<string, any>): void {
    const type = String(d.requestType);
    const request: SentRequest = { type, data: (d.requestData ?? {}) as Record<string, unknown>, ok: true };
    this.requests.push(request);
    let responseData: Record<string, unknown> = {};
    if (type === "GetCurrentProgramScene") responseData = { currentProgramSceneName: this.currentScene };
    if (type === "SetCurrentProgramScene") {
      this.currentScene = String(request.data.sceneName);
      responseData = {};
    }
    if (type === "GetStreamStatus") responseData = { outputActive: true, outputTimecode: "00:01:02.000" };
    if (type === "SaveSourceScreenshot") this.screenshot = String(request.data.imageFilePath);
    const reply = {
      op: 7,
      d: { requestType: type, requestId: d.requestId, requestStatus: { result: true, code: 100 }, responseData },
    };
    setTimeout(() => this.onmessage?.({ data: JSON.stringify(reply) }), 0);
  }

  hello(): void {
    this.onmessage?.({
      data: JSON.stringify({
        op: 0,
        d: { rpcVersion: 1, authentication: { challenge: "challenge", salt: "salt" } },
      }),
    });
  }

  identified(): void {
    this.onmessage?.({ data: JSON.stringify({ op: 2, d: {} }) });
  }

  last(type: string): SentRequest | undefined {
    return [...this.requests].reverse().find((entry) => entry.type === type);
  }
}

async function waitFor(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise<void>((done) => setTimeout(done, 5));
  }
  throw new Error("condition never held");
}

function connected(): { controller: ObsController; socket: FakeSocket } {
  let socket: FakeSocket | null = null;
  const controller = new ObsController({
    config: CONFIG,
    createSocket: () => {
      socket = new FakeSocket();
      return socket;
    },
    backoffBaseMs: 5,
    requestTimeoutMs: 500,
  });
  controller.start();
  socket!.hello();
  socket!.identified();
  return { controller, socket: socket! };
}

describe("the scene rule", () => {
  test("only a live character in a loaded world may show the game", () => {
    expect(sceneKindFor({ inGame: true, playerDead: false, countdown: false, gameState: "IngameState" })).toBe("ai");
    expect(sceneKindFor({ inGame: true, playerDead: true, countdown: false, gameState: "IngameState" })).toBe("standby");
    expect(sceneKindFor({ inGame: true, playerDead: false, countdown: true, gameState: "IngameState" })).toBe("standby");
    expect(sceneKindFor({ inGame: false, playerDead: false, countdown: false, gameState: "MainMenu" })).toBe("standby");
    expect(sceneKindFor(null)).toBe("standby");
    expect(sceneNameFor("ai", CONFIG)).toBe("PZ-AI-Live");
    expect(sceneNameFor("standby", CONFIG)).toBe("PZ-Standby");
  });

  test("the credentials are the ones OBS expects: sha256 over the salt, then the challenge", () => {
    const secret = createHash("sha256").update("pw" + "salt").digest("base64");
    const expected = createHash("sha256").update(secret + "challenge").digest("base64");
    expect(obsAuthString("pw", "salt", "challenge")).toBe(expected);
  });

  test("OBS settings come from MYELIN_OBS_* and fall back to OBS_WS_*", () => {
    const config = loadObsConfig((key) =>
      key === "OBS_WS_URL" ? "ws://127.0.0.1:4455" : key === "OBS_WS_PASSWORD" ? "pw" : undefined,
    );
    expect(config.url).toBe("ws://127.0.0.1:4455");
    expect(config.password).toBe("pw");
    expect(config.sceneAi).toBe("PZ-AI-Live");
    expect(config.sceneStandby).toBe("PZ-Standby");
  });
});

describe("the OBS controller", () => {
  test("identifies with the salted challenge and follows inGame / dead / countdown", async () => {
    const { controller, socket } = connected();
    const identify = socket.sent.find((message) => message.op === 1);
    expect(identify?.d.authentication).toBe(obsAuthString("pw", "salt", "challenge"));

    await waitFor(() => socket.last("GetCurrentProgramScene") !== undefined);
    controller.update({ inGame: true, playerDead: false, countdown: false, gameState: "IngameState" });
    await waitFor(() => socket.currentScene === "PZ-AI-Live");
    await waitFor(() => controller.status().currentScene === "PZ-AI-Live");
    expect(controller.status().currentScene).toBe("PZ-AI-Live");
    expect(controller.status().targetScene).toBe("PZ-AI-Live");

    controller.update({ inGame: true, playerDead: false, countdown: true, gameState: "IngameState" });
    await waitFor(() => socket.currentScene === "PZ-Standby");
    await waitFor(() => controller.status().currentScene === "PZ-Standby");
    expect(controller.status().currentScene).toBe("PZ-Standby");

    controller.update({ inGame: true, playerDead: false, countdown: false, gameState: "IngameState" });
    await waitFor(() => socket.currentScene === "PZ-AI-Live");
    await waitFor(() => controller.status().currentScene === "PZ-AI-Live");
    expect(socket.sent.filter((message) => message.op === 6)).not.toHaveLength(0);
    controller.stop();
  });

  test("a controller that has seen nothing does not touch the program scene", async () => {
    const { controller, socket } = connected();
    await waitFor(() => socket.last("GetCurrentProgramScene") !== undefined);
    await new Promise<void>((done) => setTimeout(done, 20));
    expect(socket.last("SetCurrentProgramScene")).toBeUndefined();
    expect(controller.status().targetScene).toBe("PZ-Standby"); // what it would want, not what it did
    controller.stop();
  });

  test("points a browser source at a URL, refreshes it and takes a 1920×1080 frame", async () => {
    const { controller, socket } = connected();
    await waitFor(() => socket.last("GetCurrentProgramScene") !== undefined);

    await controller.setBrowserSourceUrl("PZ-Overlay", "http://127.0.0.1:18999/overlay");
    const settings = socket.last("SetInputSettings");
    expect(settings?.data.inputName).toBe("PZ-Overlay");
    expect((settings?.data.inputSettings as Record<string, unknown>).url).toBe("http://127.0.0.1:18999/overlay");
    expect(settings?.data.overlay).toBe(true);

    await controller.refreshBrowserSource("PZ-Overlay");
    const refresh = socket.last("PressInputPropertiesButton");
    expect(refresh?.data.propertyName).toBe("refreshnocache");

    await controller.saveScreenshot("PZ-AI-Live", "C:\\shots\\frame.png");
    expect(socket.screenshot).toBe("C:\\shots\\frame.png");
    const shot = socket.last("SaveSourceScreenshot");
    expect(shot?.data.imageWidth).toBe(1920);
    expect(shot?.data.imageHeight).toBe(1080);
    controller.stop();
  });
});
