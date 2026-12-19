import type { EventHandles } from "@larksuiteoapi/node-sdk";

import type { ChannelMessage, ChannelTransport } from "./ChannelTransport.ts";

type MessageEvent = Parameters<NonNullable<EventHandles["im.message.receive_v1"]>>[0];

const logger = { error() {}, warn() {}, info() {}, debug() {}, trace() {} };
const appIdPattern = /^cli_[0-9a-fA-F]{16}$/;
const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256 && !/\s/.test(value);

function normalize(data: MessageEvent, appId: string): ChannelMessage | undefined {
  const { sender, message, tenant_key: tenantId } = data;
  if (
    data.app_id !== appId ||
    !sender ||
    !message ||
    sender.sender_type !== "user" ||
    message.chat_type !== "p2p" ||
    message.message_type !== "text" ||
    !identifier(tenantId) ||
    (sender.tenant_key !== undefined && sender.tenant_key !== tenantId) ||
    !identifier(sender.sender_id?.open_id) ||
    !identifier(message.chat_id) ||
    !identifier(message.message_id) ||
    typeof message.create_time !== "string" ||
    !/^\d{1,16}$/.test(message.create_time) ||
    typeof message.content !== "string" ||
    message.content.length > 100_000
  )
    return undefined;
  const sentAt = Number(message.create_time);
  if (!Number.isSafeInteger(sentAt) || sentAt <= 0) return undefined;
  try {
    const content: unknown = JSON.parse(message.content);
    if (
      !content ||
      typeof content !== "object" ||
      !("text" in content) ||
      typeof content.text !== "string" ||
      content.text.length === 0 ||
      content.text.length > 20_000
    )
      return undefined;
    return {
      tenantId,
      chatId: message.chat_id,
      senderId: sender.sender_id.open_id,
      messageId: message.message_id,
      sentAt,
      text: content.text,
    };
  } catch {
    return undefined;
  }
}

export const feishuTransport: ChannelTransport = {
  async register({ appId, signal, onCode }) {
    if (signal.aborted || (appId !== undefined && !appIdPattern.test(appId))) {
      throw new Error("Feishu registration failed");
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) controller.abort();
    try {
      const sdk = await import("@larksuiteoapi/node-sdk");
      if (controller.signal.aborted) throw new Error("Registration cancelled");
      const result = await sdk.registerApp({
        domain: "accounts.feishu.cn",
        larkDomain: "accounts.feishu.cn",
        signal: controller.signal,
        ...(appId ? { appId } : { createOnly: true }),
        addons: {
          preset: false,
          scopes: { tenant: ["im:message.p2p_msg:readonly", "im:message:send_as_bot"] },
          events: { items: { tenant: ["im.message.receive_v1"] } },
        },
        onStatusChange: ({ status }) => {
          if (status === "domain_switched") controller.abort();
        },
        onQRCodeReady: ({ url, expireIn }) => {
          const parsed = new URL(url);
          if (
            controller.signal.aborted ||
            parsed.protocol !== "https:" ||
            parsed.hostname !== "open.feishu.cn" ||
            parsed.port ||
            parsed.username ||
            parsed.password ||
            parsed.pathname !== "/page/launcher" ||
            !Number.isFinite(expireIn) ||
            expireIn <= 0
          )
            throw new Error("Invalid registration code");
          onCode(url, expireIn);
        },
      });
      if (
        controller.signal.aborted ||
        !appIdPattern.test(result.client_id) ||
        (appId !== undefined && appId !== result.client_id) ||
        !identifier(result.client_secret) ||
        result.user_info?.tenant_brand === "lark"
      )
        throw new Error("Invalid registration result");
      return { appId: result.client_id, secret: result.client_secret };
    } catch {
      throw new Error("Feishu registration failed");
    } finally {
      signal.removeEventListener("abort", abort);
      controller.abort();
    }
  },
  async connect({ credentials, receive, status, signal }) {
    if (
      signal.aborted ||
      !appIdPattern.test(credentials.appId) ||
      !identifier(credentials.secret)
    ) {
      throw new Error("Feishu connection failed");
    }
    status("connecting");
    let sdk: typeof import("@larksuiteoapi/node-sdk");
    try {
      sdk = await import("@larksuiteoapi/node-sdk");
    } catch {
      status("failed");
      throw new Error("Feishu connection failed");
    }
    if (signal.aborted) throw new Error("Feishu connection failed");
    const client = new sdk.Client({
      appId: credentials.appId,
      appSecret: credentials.secret,
      domain: sdk.Domain.Feishu,
      logger,
    });
    const dispatcher = new sdk.EventDispatcher({ logger }).register({
      "im.message.receive_v1": async (data) => {
        const message = normalize(data, credentials.appId);
        if (message && !signal.aborted && !closed) {
          try {
            await receive(message);
          } catch {
            throw new Error("Feishu message handling failed");
          }
        }
      },
    });
    let closed = false;
    const lifetime = new AbortController();
    let settled = false;
    let rejectReady: (error: Error) => void = () => {};
    let resolveReady: () => void = () => {};
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    let readinessTimer: ReturnType<typeof setTimeout> | undefined;
    const ws = new sdk.WSClient({
      appId: credentials.appId,
      appSecret: credentials.secret,
      domain: sdk.Domain.Feishu,
      logger,
      autoReconnect: true,
      handshakeTimeoutMs: 15_000,
      onReady: () => {
        if (closed || settled) return;
        settled = true;
        clearTimeout(readinessTimer);
        status("online");
        resolveReady();
      },
      onReconnecting: () => {
        if (!closed) status("connecting");
      },
      onReconnected: () => {
        if (!closed) status("online");
      },
      onError: () => {
        if (closed) return;
        status("failed");
        if (!settled) {
          settled = true;
          clearTimeout(readinessTimer);
          rejectReady(new Error("Feishu connection failed"));
        }
      },
    });
    const close = () => {
      if (closed) return;
      closed = true;
      lifetime.abort();
      clearTimeout(readinessTimer);
      signal.removeEventListener("abort", close);
      ws.close({ force: true });
      if (!settled) {
        settled = true;
        rejectReady(new Error("Feishu connection failed"));
      }
    };
    // @effect-diagnostics-next-line globalTimers:off -- The SDK callback adapter owns this cancellable deadline outside Effect.
    readinessTimer = setTimeout(() => {
      if (closed || settled) return;
      settled = true;
      status("failed");
      rejectReady(new Error("Feishu connection failed"));
    }, 45_000);
    readinessTimer.unref();
    signal.addEventListener("abort", close, { once: true });
    if (signal.aborted) close();
    else {
      void ws.start({ eventDispatcher: dispatcher }).catch(() => {
        if (!closed) {
          status("failed");
          if (!settled) {
            settled = true;
            clearTimeout(readinessTimer);
            rejectReady(new Error("Feishu connection failed"));
          }
        }
      });
    }
    try {
      await ready;
    } catch {
      close();
      throw new Error("Feishu connection failed");
    }
    return {
      close,
      async send(
        chatId,
        text,
        uuid,
        options?: { signal: AbortSignal; authorize: () => Promise<boolean> },
      ) {
        if (
          closed ||
          signal.aborted ||
          !options ||
          options.signal.aborted ||
          !identifier(chatId) ||
          !identifier(uuid) ||
          !text ||
          text.length > 20_000
        ) {
          throw new Error("Feishu send failed");
        }
        try {
          const requestSignal = AbortSignal.any([signal, lifetime.signal, options.signal]);
          const token: unknown = await client.tokenManager.getTenantAccessToken();
          if (
            requestSignal.aborted ||
            typeof token !== "string" ||
            !token ||
            token.length > 8192 ||
            /\s/.test(token) ||
            !(await options.authorize())
          ) {
            throw new Error("Feishu send failed");
          }
          if (requestSignal.aborted) throw new Error("Feishu send failed");
          // @effect-diagnostics-next-line globalFetch:off -- The SDK callback must fence this POST after token acquisition and combine both abort signals.
          const response = await fetch(
            "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id",
            {
              method: "POST",
              redirect: "error",
              signal: requestSignal,
              headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
              body: JSON.stringify({
                receive_id: chatId,
                msg_type: "text",
                content: JSON.stringify({ text: text.replaceAll("<", "＜").replaceAll(">", "＞") }),
                uuid,
              }),
            },
          );
          const result: unknown = await response.json();
          if (
            !response.ok ||
            !result ||
            typeof result !== "object" ||
            !("code" in result) ||
            result.code !== 0
          ) {
            throw new Error("Feishu send failed");
          }
        } catch {
          throw new Error("Feishu send failed");
        }
      },
    };
  },
};
