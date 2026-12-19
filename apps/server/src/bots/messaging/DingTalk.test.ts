import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { dingTalkTransport } from "./DingTalk.ts";

class FakeSocket extends EventTarget {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  static created: () => void = () => {};
  readyState = 0;
  sent: unknown[] = [];
  readonly url: URL;
  constructor(url: URL) {
    super();
    this.url = url;
    FakeSocket.instances.push(this);
    FakeSocket.created();
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
  message(frame: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }
}

const incoming = {
  chatbotCorpId: "corp",
  senderCorpId: "corp",
  senderStaffId: "staff",
  robotCode: "app",
  conversationId: "chat",
  conversationType: "1",
  msgId: "msg",
  createAt: 1730000000123,
  msgtype: "text",
  text: { content: "hello" },
};
const frame = (value: unknown, messageId = "delivery") => ({
  type: "CALLBACK",
  headers: { topic: "/v1.0/im/bot/messages/get", messageId },
  data: JSON.stringify(value),
});
const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

describe("DingTalk transport", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    FakeSocket.instances = [];
  });
  async function setup(receive = vi.fn(async (_message: unknown) => {})) {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          endpoint: "wss://stream.dingtalk.com/connect",
          ticket: "ticket",
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeSocket);
    const statuses: string[] = [];
    const controller = new AbortController();
    const created = new Promise<void>((resolve) => {
      FakeSocket.created = resolve;
    });
    const pending = dingTalkTransport.connect({
      credentials: { appId: "app", secret: "secret" },
      signal: controller.signal,
      receive,
      status: (value) => statuses.push(value),
    });
    await created;
    const ws = FakeSocket.instances[0]!;
    ws.open();
    return { ws, connection: await pending, fetchMock, receive, statuses, controller };
  }

  it("authenticates identities and acknowledges only after durable receipt", async () => {
    let done: () => void = () => {};
    const receive = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          done = resolve;
        }),
    );
    const { ws, connection } = await setup(receive);
    ws.message(frame(incoming));
    expect(receive).toHaveBeenCalledWith({
      tenantId: "corp",
      chatId: "chat",
      senderId: "staff",
      messageId: "msg",
      sentAt: 1730000000123,
      text: "hello",
    });
    expect(ws.sent).toHaveLength(0);
    done();
    await flush();
    expect(ws.sent).toEqual([
      {
        code: 200,
        headers: { contentType: "application/json", messageId: "delivery" },
        message: "OK",
        data: '{"response":{}}',
      },
    ]);
    for (const bad of [
      { ...incoming, senderCorpId: "other" },
      { ...incoming, chatbotCorpId: undefined },
      { ...incoming, robotCode: "other" },
      { ...incoming, senderStaffId: "" },
      { ...incoming, conversationType: "2", isInAtList: false },
    ])
      ws.message(frame(bad));
    await flush();
    expect(receive).toHaveBeenCalledTimes(1);
    ws.message({ type: "SYSTEM", headers: { topic: "ping" }, data: "ping" });
    expect(ws.sent.at(-1)).toEqual({
      code: 200,
      headers: { topic: "ping" },
      message: "OK",
      data: "ping",
    });
    connection.close();
  });

  it("delivers group mentions and explicit unsupported messages and does not ack receipt failure", async () => {
    const receive = vi.fn(async (_message: unknown) => {});
    const { ws, connection } = await setup(receive);
    ws.message(frame({ ...incoming, conversationType: "2", isInAtList: true, msgtype: "picture" }));
    await flush();
    expect(receive).toHaveBeenCalledWith(
      expect.objectContaining({ group: true, unsupported: true, messageId: "msg" }),
    );
    receive.mockRejectedValueOnce(new Error("private error"));
    ws.message(frame(incoming, "fail"));
    await flush();
    expect(ws.sent).toHaveLength(1);
    connection.close();
  });

  it("fences sends after token and uses only the exact approved target", async () => {
    const { connection, fetchMock } = await setup();
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ accessToken: "token", expireIn: 7200 })),
    );
    const deny = vi.fn(async () => false);
    const signal = new AbortController().signal;
    await expect(
      connection.send("chat", "hello", "uuid", {
        signal,
        authorize: deny,
        receiver: { senderId: "staff", group: false },
      }),
    ).rejects.toThrow("DingTalk send failed");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]![0]).toBe(
      "https://api.dingtalk.com/v1.0/gateway/connections/open",
    );
    expect(fetchMock.mock.calls[1]![0]).toBe("https://api.dingtalk.com/v1.0/oauth2/accessToken");
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ accessToken: "token", expireIn: 7200 })),
    );
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          processQueryKey: "query",
          invalidStaffIdList: [],
          flowControlledStaffIdList: [],
        }),
      ),
    );
    await connection.send("chat", "hello", "uuid", {
      signal,
      authorize: async () => true,
      receiver: { senderId: "staff", group: false },
    });
    expect(fetchMock.mock.calls[3]![0]).toBe(
      "https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend",
    );
    expect(JSON.parse(String(fetchMock.mock.calls[3]![1]?.body))).toEqual({
      robotCode: "app",
      msgKey: "sampleText",
      msgParam: '{"content":"hello"}',
      userIds: ["staff"],
    });
    expect(fetchMock.mock.calls[3]![1]).toMatchObject({
      redirect: "error",
      headers: expect.objectContaining({ "x-acs-dingtalk-access-token": "token" }),
    });
    await expect(connection.send("chat", "hello", "uuid")).rejects.toThrow("DingTalk send failed");
    connection.close();
  });

  it("sends to the approved group, rejects uncertain outcomes, and never retries a message POST", async () => {
    const { connection, fetchMock } = await setup();
    const options = {
      signal: new AbortController().signal,
      authorize: async () => true,
      receiver: { senderId: "staff", group: true },
    };
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ accessToken: "token", expireIn: 7200 })),
    );
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ processQueryKey: "query" })));
    await connection.send("group-chat", "hi", "id", options);
    expect(fetchMock.mock.calls[2]![0]).toBe(
      "https://api.dingtalk.com/v1.0/robot/groupMessages/send",
    );
    expect(JSON.parse(String(fetchMock.mock.calls[2]![1]?.body))).toMatchObject({
      openConversationId: "group-chat",
    });
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ accessToken: "token", expireIn: 7200 })),
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ processQueryKey: "query", invalidStaffIdList: ["staff"] })),
    );
    await expect(connection.send("group-chat", "hi", "id", options)).rejects.toThrow(
      "DingTalk send failed",
    );
    expect(fetchMock).toHaveBeenCalledTimes(5);
    connection.close();
  });

  it("closes cleanly and reconnects with a fresh gateway ticket", async () => {
    const { ws, connection, fetchMock, statuses } = await setup();
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          endpoint: "wss://stream.dingtalk.com/connect",
          ticket: "new-ticket",
        }),
      ),
    );
    vi.useFakeTimers();
    const created = new Promise<void>((resolve) => {
      FakeSocket.created = resolve;
    });
    ws.close();
    expect(statuses).toEqual(["connecting", "online", "connecting"]);
    await vi.advanceTimersByTimeAsync(1000);
    await created;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    FakeSocket.instances[1]!.open();
    expect(statuses.at(-1)).toBe("online");
    connection.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(["wss://evil.example/connect", "wss://stream.dingtalk.io/connect"])(
    "rejects untrusted or non-domestic socket endpoint %s",
    async (endpoint) => {
      vi.stubGlobal("WebSocket", FakeSocket);
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>().mockResolvedValue(
          new Response(
            JSON.stringify({
              endpoint,
              ticket: "private-ticket",
            }),
          ),
        ),
      );
      await expect(
        dingTalkTransport.connect({
          credentials: { appId: "app", secret: "secret" },
          signal: new AbortController().signal,
          receive: async () => {},
          status: () => {},
        }),
      ).rejects.toThrow("DingTalk connection failed");
      expect(FakeSocket.instances).toHaveLength(0);
    },
  );
});
