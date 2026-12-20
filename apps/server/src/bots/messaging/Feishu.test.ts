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
  identity: vi.fn(),
  register: vi.fn<(options: RegistrationOptions) => Promise<RegistrationResult>>(),
  started: () => {},
}));

vi.mock("@larksuiteoapi/node-sdk", () => ({
  Domain: { Feishu: 0 },
  Client: class {
    tokenManager = { getTenantAccessToken: mocks.token };
    request = mocks.identity;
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

import { FeishuReactionError, feishuTransport } from "./Feishu.ts";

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
    mocks.identity.mockReset();
    mocks.identity.mockResolvedValue({ code: 0, bot: { open_id: "ou_bot" } });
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

  it("accepts only actual bot mentions in non-topic groups and normalizes DM media", async () => {
    const started = waitForStart();
    const receive = vi.fn(async () => {});
    const connecting = feishuTransport.connect({
      credentials: { appId, secret: "secret" },
      signal: new AbortController().signal,
      status: () => {},
      receive,
    });
    await started;
    mocks.ws?.options.onReady?.();
    const connection = await connecting;
    const handle = mocks.ws!.dispatcher!.handlers["im.message.receive_v1"]!;
    const group = {
      ...event,
      message: {
        ...event.message,
        chat_type: "group",
        content: JSON.stringify({ text: "@_user_1 hello" }),
        mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "bot" }],
      },
    };
    await handle(group);
    expect(receive).toHaveBeenCalledWith(expect.objectContaining({ group: true, text: "hello" }));
    await handle({
      ...group,
      message: { ...group.message, mentions: [{ key: "@_all", id: { open_id: "ou_bot" } }] },
    });
    await handle({
      ...group,
      message: {
        ...group.message,
        mentions: [
          ...group.message.mentions,
          { key: "@_all", id: { open_id: "ou_bot" }, name: "all" },
        ],
      },
    });
    await handle({
      ...group,
      message: { ...group.message, mentions: [{ key: "@_user_1", id: { open_id: "ou_other" } }] },
    });
    await handle({ ...group, message: { ...group.message, parent_id: "om_parent" } });
    for (const field of ["root_id", "parent_id", "thread_id"]) {
      await handle({
        ...event,
        message: {
          ...event.message,
          [field]: "om_topic",
          content: JSON.stringify({ text: "/new" }),
        },
      });
      await handle({ ...event, message: { ...event.message, [field]: "om_topic" } });
    }
    expect(receive).toHaveBeenCalledTimes(1);
    await handle({
      ...event,
      message: {
        ...event.message,
        message_type: "image",
        content: JSON.stringify({ image_key: "img_123" }),
      },
    });
    expect(receive).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: "",
        media: { kind: "image", key: "img_123", name: "image" },
      }),
    );
    await handle({
      ...event,
      message: {
        ...event.message,
        message_type: "file",
        content: JSON.stringify({ file_key: "file_1", file_name: "report.pdf" }),
      },
    });
    expect(receive).toHaveBeenLastCalledWith(
      expect.objectContaining({ media: { kind: "file", key: "file_1", name: "report.pdf" } }),
    );
    await handle({ ...event, message: { ...event.message, message_type: "audio", content: "{}" } });
    expect(receive).toHaveBeenLastCalledWith(expect.objectContaining({ unsupported: true }));
    connection.close();
  });

  it("downloads only bounded resources and rejects opaque path injection", async () => {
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
    const media = { kind: "image" as const, key: "img_123", name: "image" };
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("hello", { headers: { "content-type": "image/png" } }));
    vi.stubGlobal("fetch", request);
    const call = new AbortController();
    expect(Buffer.from(await connection.download!("om_msg", media, call.signal)).toString()).toBe(
      "hello",
    );
    expect(request).toHaveBeenCalledWith(
      "https://open.feishu.cn/open-apis/im/v1/messages/om_msg/resources/img_123?type=image",
      expect.objectContaining({
        method: "GET",
        redirect: "error",
        headers: { Authorization: "Bearer tenant-token" },
      }),
    );
    await expect(connection.download!("../invalid", media, call.signal)).rejects.toThrow(
      "Feishu download failed",
    );
    request.mockResolvedValueOnce(new Response(Buffer.alloc(2 * 1024 * 1024 + 1)));
    await expect(connection.download!("om_msg", media, call.signal)).rejects.toThrow(
      "Feishu download failed",
    );
    request.mockResolvedValueOnce(
      new Response("{}", { headers: { "content-type": "application/json" } }),
    );
    await expect(connection.download!("om_msg", media, call.signal)).rejects.toThrow(
      "Feishu download failed",
    );
    connection.close();
  });

  it("cancels resource requests before headers and while reading on timeout or close", async () => {
    const media = { kind: "file" as const, key: "file_1", name: "test.txt" };
    for (const phase of ["headers", "body"] as const) {
      for (const cause of ["call", "close"] as const) {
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
        const call = new AbortController();
        let requestStarted: () => void = () => {};
        const startedRequest = new Promise<void>((resolve) => {
          requestStarted = resolve;
        });
        const cancel = vi.fn();
        const request = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
          if (phase === "headers") {
            requestStarted();
            return new Promise((_resolve, reject) =>
              init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
                once: true,
              }),
            );
          }
          const body = new ReadableStream<Uint8Array>({
            pull() {
              requestStarted();
            },
            cancel,
          });
          return Promise.resolve(new Response(body));
        });
        vi.stubGlobal("fetch", request);
        const pending = connection.download!("om_message", media, call.signal);
        await startedRequest;
        const failure = expect(pending).rejects.toThrow("Feishu download failed");
        if (cause === "call") call.abort();
        else connection.close();
        await failure;
        expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
        if (phase === "body") expect(cancel).toHaveBeenCalledOnce();
        connection.close();
      }
    }
  });

  it("stops waiting for a resource token on cancellation without issuing a resource GET", async () => {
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
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", request);
    let resolveToken: (token: string) => void = () => {};
    mocks.token.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveToken = resolve;
        }),
    );
    const call = new AbortController();
    const pending = connection.download!(
      "om_message",
      { kind: "image", key: "img_1", name: "image" },
      call.signal,
    );
    const failure = expect(pending).rejects.toThrow("Feishu download failed");
    call.abort();
    await failure;
    resolveToken("tenant-token");
    expect(request).not.toHaveBeenCalled();
    connection.close();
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

  it("classifies missing reaction scope without exposing upstream details", async () => {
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
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 99991672,
          msg: "Access denied. One of the following scopes is required: im:message.reactions:write_only",
          error: { log_id: "private-log-id" },
        }),
        { status: 403 },
      ),
    );
    vi.stubGlobal("fetch", request);
    const options = { signal: new AbortController().signal, authorize: async () => true };
    const error = await connection.react!("om_message", { emoji: "Typing" }, options).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(FeishuReactionError);
    expect(error).toMatchObject({
      message: "Feishu reaction failed",
      reason: "permission",
      code: 99991672,
    });
    expect(JSON.stringify(error)).not.toContain("private-log-id");
    expect(JSON.stringify(error)).not.toContain("Access denied");
    for (const [response, reason, code] of [
      [
        new Response(JSON.stringify({ code: 1234, msg: "sensitive" }), { status: 400 }),
        "rejected",
        1234,
      ],
      [new Response("not json"), "invalid-response", undefined],
      [
        new Response(JSON.stringify({ code: "99991672", msg: "sensitive" })),
        "invalid-response",
        undefined,
      ],
      [new Response(JSON.stringify({ code: -1 })), "invalid-response", undefined],
      [
        new Response(JSON.stringify({ code: Number.MAX_SAFE_INTEGER + 1 })),
        "invalid-response",
        undefined,
      ],
      [new Response(JSON.stringify({ code: 0 })), "invalid-response", undefined],
    ] as const) {
      request.mockResolvedValueOnce(response);
      const failure = await connection.react!("om_message", { emoji: "Typing" }, options).catch(
        (e: unknown) => e,
      );
      expect(failure).toBeInstanceOf(FeishuReactionError);
      expect(failure).toMatchObject({ message: "Feishu reaction failed", reason });
      expect(failure).toHaveProperty("code", code);
      expect(JSON.stringify(failure)).not.toContain("sensitive");
    }
    request.mockRejectedValueOnce(new Error("private network detail"));
    await expect(
      connection.react!("om_message", { remove: "reaction" }, options),
    ).rejects.toMatchObject({ message: "Feishu reaction failed", reason: "transport" });
    connection.close();
  });

  it("creates and removes reactions using validated, encoded ids", async () => {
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
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 0, data: { reaction_id: "reaction==" } })),
      )
      .mockResolvedValueOnce(new Response('{"code":0}'))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ code: 0, data: { reaction_id: "cross" } })),
      );
    vi.stubGlobal("fetch", request);
    const options = { signal: new AbortController().signal, authorize: async () => true };
    await expect(connection.react!("om_message", { emoji: "Typing" }, options)).resolves.toBe(
      "reaction==",
    );
    await expect(
      connection.react!("om_message", { remove: "reaction==" }, options),
    ).resolves.toBeUndefined();
    await expect(connection.react!("om_message", { emoji: "CrossMark" }, options)).resolves.toBe(
      "cross",
    );
    expect(request.mock.calls[0]?.[0]).toBe(
      "https://open.feishu.cn/open-apis/im/v1/messages/om_message/reactions",
    );
    expect(request.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      redirect: "error",
      body: JSON.stringify({ reaction_type: { emoji_type: "Typing" } }),
    });
    expect(request.mock.calls[1]?.[0]).toBe(
      "https://open.feishu.cn/open-apis/im/v1/messages/om_message/reactions/reaction%3D%3D",
    );
    expect(request.mock.calls[1]?.[1]).toMatchObject({ method: "DELETE", redirect: "error" });
    expect(JSON.parse(String(request.mock.calls[2]?.[1]?.body))).toEqual({
      reaction_type: { emoji_type: "CrossMark" },
    });
    const count = request.mock.calls.length;
    await expect(connection.react!("../message", { emoji: "Typing" }, options)).rejects.toThrow(
      "Feishu reaction failed",
    );
    await expect(connection.react!("om_message", { remove: "../bad" }, options)).rejects.toThrow(
      "Feishu reaction failed",
    );
    expect(request).toHaveBeenCalledTimes(count);
    for (const result of [
      { code: 4, msg: "secret" },
      { code: 0 },
      { code: 0, data: { reaction_id: "../bad" } },
    ]) {
      request.mockResolvedValueOnce(new Response(JSON.stringify(result)));
      await expect(connection.react!("om_message", { emoji: "Typing" }, options)).rejects.toThrow(
        "Feishu reaction failed",
      );
    }
    request.mockRejectedValueOnce(new Error("secret"));
    await expect(connection.react!("om_message", { remove: "id" }, options)).rejects.toThrow(
      "Feishu reaction failed",
    );
    connection.close();
  });

  it("fences reactions after token acquisition and aborts in-flight requests", async () => {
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
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", request);
    let finishToken: (token: string) => void = () => {};
    mocks.token.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishToken = resolve;
        }),
    );
    let allowed = true;
    const options = { signal: new AbortController().signal, authorize: async () => allowed };
    const pending = connection.react!("om_message", { emoji: "Typing" }, options);
    allowed = false;
    finishToken("tenant-token");
    await expect(pending).rejects.toThrow("Feishu reaction failed");
    expect(request).not.toHaveBeenCalled();
    mocks.token.mockResolvedValue("tenant-token");
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      connection.react!(
        "om_message",
        { remove: "id" },
        { signal: aborted.signal, authorize: async () => true },
      ),
    ).rejects.toThrow("Feishu reaction failed");
    let requested: () => void = () => {};
    const requestStarted = new Promise<void>((resolve) => {
      requested = resolve;
    });
    request.mockImplementation((_url, init) => {
      requested();
      return new Promise((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new Error("secret")), { once: true }),
      );
    });
    const inflight = connection.react!(
      "om_message",
      { remove: "id" },
      { signal: new AbortController().signal, authorize: async () => true },
    );
    await requestStarted;
    connection.close();
    await expect(inflight).rejects.toThrow("Feishu reaction failed");
    await expect(connection.react!("om_message", { emoji: "Typing" }, options)).rejects.toThrow(
      "Feishu reaction failed",
    );
    expect(request).toHaveBeenCalledOnce();
  });

  it("welcomes only the scanner and validates the official receipt", async () => {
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
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          code: 0,
          data: { chat_id: "oc_receipt", sender: { tenant_key: "tenant_1" } },
        }),
      ),
    );
    vi.stubGlobal("fetch", request);
    const options = { signal: new AbortController().signal, authorize: async () => true };
    await expect(
      connection.welcome!("ou_scanner", "hello <all>", "uuid", options),
    ).resolves.toEqual({ chatId: "oc_receipt", tenantId: "tenant_1" });
    expect(request).toHaveBeenCalledOnce();
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(JSON.parse(String(init?.body))).toMatchObject({
      receive_id: "ou_scanner",
      uuid: "uuid",
      msg_type: "text",
      content: JSON.stringify({ text: "hello ＜all＞" }),
    });
    request.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 0,
          data: { chat_id: "oc_chat", sender: { tenant_key: "bad tenant" } },
        }),
      ),
    );
    await expect(connection.welcome!("ou_scanner", "hi", "uuid", options)).resolves.toEqual({
      chatId: "oc_chat",
    });
    for (const result of [
      { code: 1, data: { chat_id: "oc_chat" } },
      { code: 0 },
      { code: 0, data: { chat_id: "oc_" } },
      { code: 0, data: { chat_id: "ou_wrong" } },
    ]) {
      request.mockResolvedValueOnce(new Response(JSON.stringify(result)));
      await expect(connection.welcome!("ou_scanner", "hi", "uuid", options)).rejects.toThrow(
        "Feishu send failed",
      );
    }
    const count = request.mock.calls.length;
    for (const invalid of ["ou_", "ou_bad/id", "oc_chat"]) {
      await expect(connection.welcome!(invalid, "hi", "uuid", options)).rejects.toThrow(
        "Feishu send failed",
      );
    }
    expect(request).toHaveBeenCalledTimes(count);
    connection.close();
  });

  it("fences welcome on token, authorization and connection cancellation", async () => {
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
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", request);
    let finishToken: (token: string) => void = () => {};
    mocks.token.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishToken = resolve;
        }),
    );
    const call = new AbortController();
    const pending = connection.welcome!("ou_scanner", "hi", "uuid", {
      signal: call.signal,
      authorize: async () => true,
    });
    call.abort();
    finishToken("tenant-token");
    await expect(pending).rejects.toThrow("Feishu send failed");
    mocks.token.mockResolvedValue("tenant-token");
    await expect(
      connection.welcome!("ou_scanner", "hi", "uuid", {
        signal: new AbortController().signal,
        authorize: async () => false,
      }),
    ).rejects.toThrow("Feishu send failed");
    expect(request).not.toHaveBeenCalled();
    let requested: () => void = () => {};
    const requestStarted = new Promise<void>((resolve) => {
      requested = resolve;
    });
    request.mockImplementation((_url, init) => {
      requested();
      return new Promise((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
      );
    });
    const inFlight = connection.welcome!("ou_scanner", "hi", "uuid", {
      signal: new AbortController().signal,
      authorize: async () => true,
    });
    await requestStarted;
    connection.close();
    await expect(inFlight).rejects.toThrow("Feishu send failed");
    expect(request).toHaveBeenCalledOnce();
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
      addons: {
        preset: false,
        scopes: {
          tenant: ["im:message.p2p_msg:readonly", "im:message:send_as_bot"],
        },
        events: { items: { tenant: ["im.message.receive_v1"] } },
      },
    });
    expect(mocks.register.mock.calls[0]?.[0]).toHaveProperty("createOnly", true);
    expect(mocks.register.mock.calls[0]?.[0]).not.toHaveProperty("appId");
    expect(onCode).toHaveBeenCalledOnce();
    mocks.register.mockResolvedValue({
      client_id: appId,
      client_secret: "secret",
      user_info: { open_id: "ou_scanner" },
    });
    await expect(feishuTransport.register!({ appId, signal, onCode })).resolves.toEqual({
      appId,
      secret: "secret",
      scannerId: "ou_scanner",
    });
    expect(mocks.register.mock.calls.at(-1)?.[0]).toMatchObject({ appId });
    expect(mocks.register.mock.calls.at(-1)?.[0]).not.toHaveProperty("createOnly");
    expect(mocks.register.mock.calls.at(-1)?.[0].addons).toEqual({
      preset: false,
      scopes: { tenant: ["im:message.p2p_msg:readonly", "im:message:send_as_bot"] },
      events: { items: { tenant: ["im.message.receive_v1"] } },
    });
    await expect(
      feishuTransport.register!({ quickConnect: true, signal, onCode }),
    ).resolves.toEqual({
      appId,
      secret: "secret",
      scannerId: "ou_scanner",
    });
    const quickOptions = mocks.register.mock.calls.at(-1)?.[0];
    expect(quickOptions).not.toHaveProperty("appId");
    expect(quickOptions).not.toHaveProperty("createOnly");
    expect(quickOptions?.addons).toEqual({
      preset: false,
      scopes: {
        tenant: [
          "im:message.p2p_msg:readonly",
          "im:message:send_as_bot",
          "im:message.reactions:write_only",
        ],
      },
      events: { items: { tenant: ["im.message.receive_v1"] } },
    });
    await expect(
      feishuTransport.register!({ appId, reactionsOnly: true, signal, onCode }),
    ).resolves.toEqual({
      appId,
      secret: "secret",
      scannerId: "ou_scanner",
    });
    const reactionOptions = mocks.register.mock.calls.at(-1)?.[0];
    expect(reactionOptions).toMatchObject({ appId });
    expect(reactionOptions).not.toHaveProperty("createOnly");
    expect(reactionOptions?.addons).toEqual({
      preset: false,
      scopes: { tenant: ["im:message.reactions:write_only"] },
    });
    const count = mocks.register.mock.calls.length;
    for (const input of [
      { reactionsOnly: true },
      { reactionsOnly: true, appId: "invalid" },
      { reactionsOnly: true, appId, quickConnect: true },
      { reactionsOnly: true, quickConnect: true },
    ]) {
      await expect(feishuTransport.register!({ ...input, signal, onCode })).rejects.toThrow(
        "Feishu registration failed",
      );
    }
    expect(mocks.register).toHaveBeenCalledTimes(count);
    for (const open_id of ["", "ou_", "ou_bad/other", "oc_chat", `ou_${"x".repeat(254)}`]) {
      mocks.register.mockResolvedValue({
        client_id: appId,
        client_secret: "secret",
        user_info: { open_id },
      });
      await expect(feishuTransport.register!({ signal, onCode })).resolves.toEqual({
        appId,
        secret: "secret",
      });
    }
    mocks.register.mockImplementation(async (options) => {
      options.onQRCodeReady({ url: "https://evil.example/page/launcher", expireIn: 600 });
      throw new Error("Invalid URL");
    });
    await expect(feishuTransport.register!({ appId, signal, onCode })).rejects.toThrow(
      "Feishu registration failed",
    );
    await expect(
      feishuTransport.register!({ appId, reactionsOnly: true, signal, onCode }),
    ).rejects.toThrow("Feishu registration failed");
    mocks.register.mockResolvedValue({
      client_id: "cli_aaaaaaaaaaaaaaaa",
      client_secret: "secret",
    });
    await expect(feishuTransport.register!({ appId, signal, onCode })).rejects.toThrow(
      "Feishu registration failed",
    );
    await expect(
      feishuTransport.register!({ appId, reactionsOnly: true, signal, onCode }),
    ).rejects.toThrow("Feishu registration failed");
  });
});
