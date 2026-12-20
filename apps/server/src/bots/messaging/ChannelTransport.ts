export interface ChannelCredentials {
  readonly appId: string;
  readonly secret: string;
}

export interface ChannelMessage {
  readonly tenantId: string;
  readonly chatId: string;
  readonly senderId: string;
  readonly messageId: string;
  readonly sentAt: number;
  readonly text: string;
  readonly group?: boolean;
  readonly topicId?: string;
  readonly media?: { readonly kind: "image" | "file"; readonly key: string; readonly name: string };
  readonly unsupported?: boolean;
}

export interface ChannelConnection {
  readonly react?: (
    messageId: string,
    change: { readonly emoji: "Typing" | "CrossMark" } | { readonly remove: string },
    options: { readonly signal: AbortSignal; readonly authorize: () => Promise<boolean> },
  ) => Promise<string | undefined>;
  readonly welcome?: (
    senderId: string,
    text: string,
    uuid: string,
    options: { readonly signal: AbortSignal; readonly authorize: () => Promise<boolean> },
  ) => Promise<{ readonly chatId: string; readonly tenantId?: string }>;
  readonly send: (
    chatId: string,
    text: string,
    uuid: string,
    options?: {
      readonly signal: AbortSignal;
      readonly authorize: () => Promise<boolean>;
      readonly receiver?: { readonly senderId: string; readonly group: boolean };
    },
  ) => Promise<void>;
  readonly download?: (
    messageId: string,
    media: NonNullable<ChannelMessage["media"]>,
    signal: AbortSignal,
  ) => Promise<Uint8Array>;
  readonly close: () => void;
}

export interface ChannelTransport {
  readonly register?: (input: {
    readonly appId?: string;
    readonly quickConnect?: boolean;
    readonly reactionsOnly?: boolean;
    readonly signal: AbortSignal;
    readonly onCode: (url: string, expiresInSeconds: number) => void;
  }) => Promise<ChannelCredentials & { readonly scannerId?: string }>;
  readonly connect: (input: {
    readonly credentials: ChannelCredentials;
    readonly receive: (message: ChannelMessage) => Promise<void>;
    readonly status: (state: "connecting" | "online" | "failed") => void;
    readonly signal: AbortSignal;
  }) => Promise<ChannelConnection>;
}
