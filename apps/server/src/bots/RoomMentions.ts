type RoomMember = {
  readonly botId: string;
  readonly handle: string;
  readonly displayName: string;
  readonly available?: boolean;
};

type RoomMentionInput = {
  readonly text: string;
  readonly members: ReadonlyArray<RoomMember>;
  readonly senderBotId?: string;
  readonly defaultReply:
    | { readonly mode: "mention-only" }
    | { readonly mode: "everyone" }
    | { readonly mode: "designated"; readonly botId: string };
};

const blank = (text: string) => text.replace(/[^\n]/gu, " ");
const mentionToken = /^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*/u;

function addressableText(text: string): string {
  let fence: string | undefined;
  const withoutFences = text.replace(/^.*$/gmu, (line) => {
    const marker = /^[ \t]*(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence) {
      if (
        marker &&
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        /^[ \t]*$/u.test(line.slice(line.indexOf(marker) + marker.length))
      )
        fence = undefined;
      return blank(line);
    }
    if (marker) {
      fence = marker;
      return blank(line);
    }
    return line;
  });
  return withoutFences
    .replace(/`+[^`\n]*`+/gu, blank)
    .replace(/^[ \t]*>.*$/gmu, blank)
    .replace(/"[^"\n]*"|“[^”\n]*”|(?<![\p{L}\p{N}_])'[^'\n]*'/gu, blank)
    .replace(/\S*[\\/]\S*/gu, blank);
}

export function resolveRoomMentions(input: RoomMentionInput): {
  readonly recipientBotIds: ReadonlyArray<string>;
  readonly unresolvedMentions: ReadonlyArray<string>;
} {
  const text = addressableText(input.text);
  const recipients = new Set<string>();
  const unresolved = new Set<string>();
  let addressed = false;

  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "@" || (i > 0 && /[\p{L}\p{N}_.@\\]/u.test(text[i - 1]!))) continue;
    const rest = text.slice(i + 1);
    const token = mentionToken.exec(rest)?.[0];
    if (!token) continue;

    const candidates = input.members.flatMap((member) =>
      [
        { name: member.handle, member, handle: true },
        { name: member.displayName, member, handle: false },
      ].filter(
        ({ name }) =>
          name.length > 0 &&
          rest.slice(0, name.length).toLowerCase() === name.toLowerCase() &&
          !/^[\p{L}\p{N}_-]|^\.[\p{L}\p{N}_-]/u.test(rest.slice(name.length)),
      ),
    );
    const longestName = Math.max(token.length, ...candidates.map(({ name }) => name.length));
    const best = candidates.filter(({ name }) => name.length === longestName);
    const handles = best.filter(({ handle }) => handle);
    const matches = handles.length > 0 ? handles : best;
    const ids = new Set(matches.map(({ member }) => member.botId));
    const mention = `@${rest.slice(0, longestName)}`;
    addressed = true;
    i += longestName;

    if (longestName === token.length && token.toLowerCase() === "everyone") {
      if (input.senderBotId === undefined) {
        for (const member of input.members)
          if (member.available !== false) recipients.add(member.botId);
      }
    } else if (ids.size === 1) {
      const member = matches[0]!.member;
      if (member.botId !== input.senderBotId) {
        if (member.available === false) unresolved.add(mention);
        else recipients.add(member.botId);
      }
    } else {
      unresolved.add(mention);
    }
  }

  if (!addressed && input.senderBotId === undefined) {
    if (input.defaultReply.mode === "everyone") {
      for (const member of input.members)
        if (member.available !== false) recipients.add(member.botId);
    } else if (input.defaultReply.mode === "designated") {
      const id = input.defaultReply.botId;
      if (input.members.some((member) => member.botId === id && member.available !== false))
        recipients.add(id);
    }
  }

  return { recipientBotIds: [...recipients], unresolvedMentions: [...unresolved] };
}

export function isRoomNoReply(text: string): boolean {
  return text.trim() === "NO_REPLY";
}
