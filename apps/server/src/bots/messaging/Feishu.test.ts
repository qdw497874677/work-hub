import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type Dispatcher = { handlers: Record<string, (data: unknown) => Promise<void>> };
type RegistrationOptions = Parameters<typeof import("@larksuiteoapi/node-sdk").registerApp>[0];
type RegistrationResult = Awaited<ReturnType<typeof import("@larksuiteoapi/node-sdk").registerApp>>;

const mocks = vi.hoisted(() => ({
  ws: undefined as
    | undefined
    | {
        options: Record<string, (...args: never[]) => void>;
        dispatcher?: Dispatcher;
        close: ReturnType<typeof vi.fn>;
      },
  token: vi.fn<() => Promise<string>>(),
  register: vi.fn<(options: RegistrationOptions) => Promise<RegistrationResult>>(),
  started: () => {},
}));

vi.mock("@larksuiteoapi/node-sdk", () => ({
  Domain: { Feishu: 0 },
  Client: class {
    tokenManager = { getTenantAccessToken: mocks.token };
  },
  EventDispatcher: class {
    handlers = {};
    register(handlers: object) {
      this.handlers = handlers;
      return this;
    }
  },
  WSClient: class {
    close = vi.fn();
    dispatcher?: Dispatcher;
    options: Record<string, (...args: never[]) => void>;
    constructor(options: Record<string, (...args: never[]) => void>) {
      this.options = options;
      mocks.ws = this;
    }
    async start({ eventDispatcher }: { eventDispatcher: Dispatcher }) {
      this.dispatcher = eventDispatcher;
      mocks.started();
    }
  },
  registerApp: mocks.register,
}));

import { feishuTransport } from "./Feishu.ts";

const appId = "cli_0123456789abcdef";
const waitForStart = () =>
  new Promise<void>((resolve) => {
    mocks.started = resolve;
  });
const event = {
  app_id: appId,
  tenant_key: "tenant",
  sender: { sender_type: "user", tenant_key: "tenant", sender_id: { open_id: "ou_user" } },
  message: {
    message_id: "om_message",
    chat_id: "oc_chat",
    chat_type: "p2p",
    message_type: "text",
    create_time: "1730000000123",
    content: JSON.stringify({ text: "hello" }),
  },
};

describe("Feishu transport", () => {
  beforeEach(() => {
    mocks.ws = undefined;
    mocks.token.mockReset();
    mocks.token.mockResolvedValue("tenant-token");
    mocks.register.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("waits for readiness, awaits delivery, reconnects, sends safely and closes", async () => {
    const statuses: string[] = [];
    const abort = new AbortController();
    let finish: () => void = () => {};
    const receive = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const started = waitForStart();
    const connecting = feishuTransport.connect({
      credentials: { appId, secret: "secret" },
      signal: abort.signal,
      status: (s) => statuses.push(s),
      receive,
    });
    await started;
    expect(statuses).toEqual(["connecting"]);
    mocks.ws?.options.onReady?.();
    const connection = await connecting;
    const handle = mocks.ws?.dispatcher?.handlers["im.message.receive_v1"];
    expect(handle).toBeDefined();
    let acknowledged = false;
    const processing = handle!(event).then(() => {
      acknowledged = true;
    });
    expect(receive).toHaveBeenCalledWith({
      tenantId: "tenant",
      senderId: "ou_user",
      chatId: "oc_chat",
      messageId: "om_message",
      sentAt: 1730000000123,
      text: "hello",
    });
    expect(acknowledged).toBe(false);
    finish();
    await processing;
    await handle!({ ...event, app_id: "other" });
    await handle!({ ...event, message: { ...event.message, chat_type: "group" } });
    expect(receive).toHaveBeenCalledTimes(1);
    mocks.ws?.options.onReconnecting?.();
    mocks.ws?.options.onReconnected?.();
    expect(statuses).toEqual(["connecting", "online", "connecting", "online"]);
    expect(mocks.ws?.close).not.toHaveBeenCalled();
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"code":0}'));
    vi.stubGlobal("fetch", request);
    const options = { signal: new AbortController().signal, authorize: async () => true };
    await expect(connection.send("oc_chat", "hello", "uuid")).rejects.toThrow("Feishu send failed");
    expect(mocks.token).not.toHaveBeenCalled();
    await connection.send("oc_chat", '<at user_id="all">', "uuid", options);
    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(JSON.parse(String(init?.body))).toMatchObject({
      receive_id: "oc_chat",
      uuid: "uuid",
      content: JSON.stringify({ text: '＜at user_id="all"＞' }),
    });
    request.mockResolvedValue(new Response('{"code":42,"msg":"secret"}'));
    await expect(connection.send("oc_chat", "hello", "uuid", options)).rejects.toThrow(
      "Feishu send failed",
    );
    abort.abort();
    expect(mocks.ws?.close).toHaveBeenCalledWith({ force: true });
    await expect(connection.send("oc_chat", "hello", "uuid", options)).rejects.toThrow(
      "Feishu send failed",
    );
  });

  it("propagates delivery failure and rejects failed initial connections safely", async () => {
    const controller = new AbortController();
    const started = waitForStart();
    const connecting = feishuTransport.connect({
      credentials: { appId, secret: "secret" },
      signal: controller.signal,
      status: () => {},
      receive: async () => {
        throw new Error("sensitive");
      },
    });
    await started;
    mocks.ws?.options.onReady?.();
    const connection = await connecting;
    await expect(mocks.ws?.dispatcher?.handlers["im.message.receive_v1"]?.(event)).rejects.toThrow(
      "Feishu message handling failed",
    );
    connection.close();
    const restarting = waitForStart();
    const failing = feishuTransport.connect({
      credentials: { appId, secret: "secret" },
      signal: controller.signal,
      status: () => {},
      receive: async () => {},
    });
    await restarting;
    mocks.ws?.options.onError?.();
    await expect(failing).rejects.toThrow("Feishu connection failed");
    expect(mocks.ws?.close).toHaveBeenCalledWith({ force: true });
  });

  it("delivers redeliveries for upstream deduplication and aborts a pending connection", async () => {
    const controller = new AbortController();
    const receive = vi.fn(async () => {});
    const started = waitForStart();
    const connecting = feishuTransport.connect({
      credentials: { appId, secret: "secret" },
      signal: controller.signal,
      status: () => {},
      receive,
    });
    await started;
    mocks.ws?.options.onReady?.();
    const connection = await connecting;
    const handle = mocks.ws?.dispatcher?.handlers["im.message.receive_v1"];
    await handle?.(event);
    await handle?.(event);
    expect(receive).toHaveBeenCalledTimes(2);
    connection.close();

    const abort = new AbortController();
    const restarting = waitForStart();
    const pending = feishuTransport.connect({
      credentials: { appId, secret: "secret" },
      signal: abort.signal,
      status: () => {},
      receive,
    });
    await restarting;
    abort.abort();
    await expect(pending).rejects.toThrow("Feishu connection failed");
    expect(mocks.ws?.close).toHaveBeenCalledWith({ force: true });
  });

  it("fails a connection that never becomes ready", async () => {
    vi.useFakeTimers();
    try {
      const statuses: string[] = [];
      const started = waitForStart();
      const pending = feishuTransport.connect({
        credentials: { appId, secret: "bad-secret" },
        signal: new AbortController().signal,
        status: (state) => statuses.push(state),
        receive: async () => {},
      });
      await started;
      const failed = expect(pending).rejects.toThrow("Feishu connection failed");
      await vi.advanceTimersByTimeAsync(45_000);
      mocks.ws?.options.onReady?.();
      await failed;
      expect(statuses).toEqual(["connecting", "failed"]);
      expect(mocks.ws?.close).toHaveBeenCalledWith({ force: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("never posts when authorization, timeout or connection is revoked during token lookup", async () => {
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", request);
    const started = waitForStart();
    const connecting = feishuTransport.connect({
      credentials: { appId, secret: "secret" },
      signal: new AbortController().signal,
      status: () => {},
      receive: async () => {},
    });
    await started;
    mocks.ws?.options.onReady?.();
    const connection = await connecting;
    let resolveToken: (token: string) => void = () => {};
    mocks.token.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveToken = resolve;
        }),
    );
    let enabled = true;
    const call = new AbortController();
    const options = { signal: call.signal, authorize: async () => enabled };
    const revoked = connection.send("oc_chat", "hello", "uuid", options);
    enabled = false;
    resolveToken("tenant-token");
    await expect(revoked).rejects.toThrow("Feishu send failed");
    expect(request).not.toHaveBeenCalled();

    enabled = true;
    const timedOut = connection.send("oc_chat", "hello", "uuid", options);
    call.abort();
    resolveToken("tenant-token");
    await expect(timedOut).rejects.toThrow("Feishu send failed");
    expect(request).not.toHaveBeenCalled();

    const closing = connection.send("oc_chat", "hello", "uuid", {
      signal: new AbortController().signal,
      authorize: async () => true,
    });
    connection.close();
    resolveToken("tenant-token");
    await expect(closing).rejects.toThrow("Feishu send failed");
    expect(request).not.toHaveBeenCalled();
  });

  it("rechecks abort after asynchronous authorization and cancels an in-flight send on close", async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    );
    vi.stubGlobal("fetch", request);
    const started = waitForStart();
    const connecting = feishuTransport.connect({
      credentials: { appId, secret: "secret" },
      signal: new AbortController().signal,
      status: () => {},
      receive: async () => {},
    });
    await started;
    mocks.ws?.options.onReady?.();
    const connection = await connecting;
    let authorizeStarted: () => void = () => {};
    const authorizationStarted = new Promise<void>((resolve) => {
      authorizeStarted = resolve;
    });
    let finishAuthorization: (allowed: boolean) => void = () => {};
    const controller = new AbortController();
    const pending = connection.send("oc_chat", "hello", "uuid", {
      signal: controller.signal,
      authorize: () => {
        authorizeStarted();
        return new Promise((resolve) => {
          finishAuthorization = resolve;
        });
      },
    });
    await authorizationStarted;
    controller.abort();
    finishAuthorization(true);
    await expect(pending).rejects.toThrow("Feishu send failed");
    expect(request).not.toHaveBeenCalled();

    let requested: () => void = () => {};
    const requestStarted = new Promise<void>((resolve) => {
      requested = resolve;
    });
    request.mockImplementation((_url, init) => {
      requested();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });
    const sending = connection.send("oc_chat", "hello", "uuid", {
      signal: new AbortController().signal,
      authorize: async () => true,
    });
    await requestStarted;
    connection.close();
    await expect(sending).rejects.toThrow("Feishu send failed");
  });

  it("requests minimal registration and rejects untrusted URLs or mismatched apps", async () => {
    mocks.register.mockImplementation(async (options) => {
      options.onQRCodeReady({
        url: "https://open.feishu.cn/page/launcher?user_code=abc",
        expireIn: 600,
      });
      return { client_id: appId, client_secret: "secret" };
    });
    const onCode = vi.fn();
    const signal = new AbortController().signal;
    await expect(feishuTransport.register!({ signal, onCode })).resolves.toEqual({
      appId,
      secret: "secret",
    });
    expect(mocks.register.mock.calls[0]?.[0]).toMatchObject({
      createOnly: true,
      addons: { preset: false },
    });
    expect(onCode).toHaveBeenCalledOnce();
    mocks.register.mockImplementation(async (options) => {
      options.onQRCodeReady({ url: "https://evil.example/page/launcher", expireIn: 600 });
      throw new Error("Invalid URL");
    });
    await expect(feishuTransport.register!({ appId, signal, onCode })).rejects.toThrow(
      "Feishu registration failed",
    );
    mocks.register.mockResolvedValue({
      client_id: "cli_aaaaaaaaaaaaaaaa",
      client_secret: "secret",
    });
    await expect(feishuTransport.register!({ appId, signal, onCode })).rejects.toThrow(
      "Feishu registration failed",
    );
  });
});
