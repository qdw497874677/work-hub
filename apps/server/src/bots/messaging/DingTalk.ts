import type { ChannelMessage, ChannelTransport } from "./ChannelTransport.ts";

const topic = "/v1.0/im/bot/messages/get";
const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 512 && !/\s/.test(value);
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function normalize(value: unknown, appId: string): ChannelMessage | undefined {
  if (!record(value)) return;
  const { senderCorpId, chatbotCorpId, senderStaffId, conversationId, msgId, createAt, msgtype } =
    value;
  const group = value.conversationType === "2";
  if (
    value.robotCode !== appId ||
    !identifier(senderCorpId) ||
    senderCorpId !== chatbotCorpId ||
    !identifier(senderStaffId) ||
    !identifier(conversationId) ||
    !identifier(msgId) ||
    (value.conversationType !== "1" && !group) ||
    (group && value.isInAtList !== true) ||
    !identifier(msgtype)
  )
    return;
  const sentAt =
    typeof createAt === "number"
      ? createAt
      : typeof createAt === "string" && /^\d{1,16}$/.test(createAt)
        ? Number(createAt)
        : NaN;
  if (!Number.isSafeInteger(sentAt) || sentAt <= 0) return;
  let text = "";
  if (msgtype === "text") {
    if (
      !record(value.text) ||
      typeof value.text.content !== "string" ||
      value.text.content.length === 0 ||
      value.text.content.length > 20_000
    )
      return;
    text = value.text.content;
  }
  return {
    tenantId: senderCorpId,
    chatId: conversationId,
    senderId: senderStaffId,
    messageId: msgId,
    sentAt,
    text,
    ...(group ? { group: true } : {}),
    ...(msgtype === "text" ? {} : { unsupported: true }),
  };
}

async function post(
  url: string,
  body: unknown,
  signal: AbortSignal,
  token?: string,
): Promise<unknown> {
  // oxlint-disable-next-line effecttsgo/global-fetch -- This Promise transport fences requests with abort signals and authorization.
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      ...(token ? { "x-acs-dingtalk-access-token": token } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error("DingTalk request failed");
  const content = await response.text();
  if (content.length > 100_000) throw new Error("DingTalk request failed");
  return JSON.parse(content);
}

export const dingTalkTransport: ChannelTransport = {
  async connect({ credentials, receive, status, signal }) {
    if (signal.aborted || !identifier(credentials.appId) || !identifier(credentials.secret))
      throw new Error("DingTalk connection failed");
    const lifetime = new AbortController();
    let closed = false;
    let socket: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let ready = false;
    let resolveReady: () => void = () => {};
    let rejectReady: (error: Error) => void = () => {};
    const connected = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const close = () => {
      if (closed) return;
      closed = true;
      lifetime.abort();
      clearTimeout(retry);
      clearTimeout(timeout);
      signal.removeEventListener("abort", close);
      socket?.close();
      if (!ready) rejectReady(new Error("DingTalk connection failed"));
    };
    signal.addEventListener("abort", close, { once: true });
    if (signal.aborted) close();
    const schedule = () => {
      if (closed) return;
      status("connecting");
      // oxlint-disable-next-line effecttsgo/global-timers -- The socket adapter owns and clears its reconnect timer.
      retry = setTimeout(
        () => {
          void open();
        },
        Math.min(1000 * 2 ** Math.min(attempt++, 6), 60_000),
      );
      retry.unref();
    };
    const open = async () => {
      try {
        const gateway = await post(
          "https://api.dingtalk.com/v1.0/gateway/connections/open",
          {
            clientId: credentials.appId,
            clientSecret: credentials.secret,
            subscriptions: [{ type: "CALLBACK", topic }],
          },
          lifetime.signal,
        );
        if (
          closed ||
          !record(gateway) ||
          typeof gateway.endpoint !== "string" ||
          !identifier(gateway.ticket)
        )
          throw new Error();
        const url = new URL(gateway.endpoint);
        if (
          url.protocol !== "wss:" ||
          url.username ||
          url.password ||
          url.port ||
          url.search ||
          url.hash ||
          !url.hostname.endsWith(".dingtalk.com")
        )
          throw new Error();
        url.searchParams.set("ticket", gateway.ticket);
        const ws = new WebSocket(url);
        socket = ws;
        // oxlint-disable-next-line effecttsgo/global-timers -- The socket adapter owns and clears its handshake deadline.
        timeout = setTimeout(() => ws.close(), 15_000);
        timeout.unref();
        ws.addEventListener("open", () => {
          if (closed || socket !== ws) return;
          clearTimeout(timeout);
          attempt = 0;
          status("online");
          if (!ready) {
            ready = true;
            resolveReady();
          }
        });
        ws.addEventListener("message", (event) => {
          void (async () => {
            if (
              closed ||
              socket !== ws ||
              typeof event.data !== "string" ||
              event.data.length > 200_000
            )
              return;
            const frame: unknown = JSON.parse(event.data);
            if (!record(frame) || !record(frame.headers)) return;
            if (frame.type === "SYSTEM") {
              if (frame.headers.topic === "ping")
                ws.send(
                  JSON.stringify({
                    code: 200,
                    headers: frame.headers,
                    message: "OK",
                    data: frame.data,
                  }),
                );
              if (frame.headers.topic === "disconnect") ws.close();
              return;
            }
            if (
              frame.type !== "CALLBACK" ||
              frame.headers.topic !== topic ||
              !identifier(frame.headers.messageId) ||
              typeof frame.data !== "string"
            )
              return;
            const message = normalize(JSON.parse(frame.data), credentials.appId);
            if (message) await receive(message);
            if (!closed && socket === ws && ws.readyState === WebSocket.OPEN)
              ws.send(
                JSON.stringify({
                  code: 200,
                  headers: { contentType: "application/json", messageId: frame.headers.messageId },
                  message: "OK",
                  data: JSON.stringify({ response: {} }),
                }),
              );
          })().catch(() => {});
        });
        ws.addEventListener("error", () => {
          ws.close();
        });
        ws.addEventListener("close", () => {
          if (socket !== ws) return;
          clearTimeout(timeout);
          socket = undefined;
          schedule();
        });
      } catch {
        if (!ready && !closed) {
          status("failed");
          close();
        } else schedule();
      }
    };
    status("connecting");
    // oxlint-disable-next-line effecttsgo/global-timers -- The socket adapter owns and clears its initial readiness deadline.
    const deadline = setTimeout(() => {
      if (!ready && !closed) {
        status("failed");
        close();
      }
    }, 45_000);
    deadline.unref();
    void open();
    try {
      await connected;
    } finally {
      clearTimeout(deadline);
    }
    return {
      close,
      async send(chatId, text, _uuid, options) {
        try {
          if (
            closed ||
            !options ||
            !options.receiver ||
            options.signal.aborted ||
            !identifier(chatId) ||
            !identifier(options.receiver.senderId) ||
            typeof options.receiver.group !== "boolean" ||
            typeof text !== "string" ||
            !text ||
            text.length > 20_000
          )
            throw new Error();
          const sendSignal = AbortSignal.any([lifetime.signal, options.signal]);
          const token = await post(
            "https://api.dingtalk.com/v1.0/oauth2/accessToken",
            {
              appKey: credentials.appId,
              appSecret: credentials.secret,
            },
            sendSignal,
          );
          if (
            !record(token) ||
            !identifier(token.accessToken) ||
            typeof token.expireIn !== "number" ||
            token.expireIn <= 0
          )
            throw new Error();
          if (sendSignal.aborted || !(await options.authorize()) || sendSignal.aborted)
            throw new Error();
          const result = await post(
            `https://api.dingtalk.com/v1.0/robot/${options.receiver.group ? "groupMessages/send" : "oToMessages/batchSend"}`,
            {
              robotCode: credentials.appId,
              msgKey: "sampleText",
              msgParam: JSON.stringify({ content: text }),
              ...(options.receiver.group
                ? { openConversationId: chatId }
                : { userIds: [options.receiver.senderId] }),
            },
            sendSignal,
            token.accessToken,
          );
          if (
            !record(result) ||
            !identifier(result.processQueryKey) ||
            (result.invalidStaffIdList !== undefined &&
              (!Array.isArray(result.invalidStaffIdList) ||
                result.invalidStaffIdList.length > 0)) ||
            (result.flowControlledStaffIdList !== undefined &&
              (!Array.isArray(result.flowControlledStaffIdList) ||
                result.flowControlledStaffIdList.length > 0))
          )
            throw new Error();
        } catch {
          throw new Error("DingTalk send failed");
        }
      },
    };
  },
};
