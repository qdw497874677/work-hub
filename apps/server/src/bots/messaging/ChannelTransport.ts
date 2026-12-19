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
}

export interface ChannelConnection {
  readonly send: (
    chatId: string,
    text: string,
    uuid: string,
    options?: { readonly signal: AbortSignal; readonly authorize: () => Promise<boolean> },
  ) => Promise<void>;
  readonly close: () => void;
}

export interface ChannelTransport {
  readonly register?: (input: {
    readonly appId?: string;
    readonly signal: AbortSignal;
    readonly onCode: (url: string, expiresInSeconds: number) => void;
  }) => Promise<ChannelCredentials>;
  readonly connect: (input: {
    readonly credentials: ChannelCredentials;
    readonly receive: (message: ChannelMessage) => Promise<void>;
    readonly status: (state: "connecting" | "online" | "failed") => void;
    readonly signal: AbortSignal;
  }) => Promise<ChannelConnection>;
}
