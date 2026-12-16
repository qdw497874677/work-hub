import type { BotId, BotRemoteSnapshot } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import type { useBotCommands } from "./botCommands";

export type BotRemoteTargetValue = {
  peerId: string;
  authority: string;
  publicationId: string;
  botId: BotId;
  label: string;
  connected: boolean;
};

export function BotRemoteTarget({
  commands,
  disabled,
  onChange,
}: {
  commands: ReturnType<typeof useBotCommands>;
  disabled: boolean;
  onChange: (target: BotRemoteTargetValue | null) => void;
}) {
  const gt = useGT();
  const [snapshot, setSnapshot] = useState<BotRemoteSnapshot | null>(null);
  const [peerKey, setPeerKey] = useState("");
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [refreshedPeer, setRefreshedPeer] = useState("");
  const [error, setError] = useState<string | null>(null);
  const sequence = useRef(0);
  const peer = snapshot?.peers.find((p) => JSON.stringify([p.peerId, p.authority]) === peerKey);
  const listings = snapshot?.directory.filter(
    (p) => p.peerId === peer?.peerId && p.authority === peer.authority,
  );
  const target = listings?.find((p) => p.publicationId === selected);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- load the selected environment's remote directory on mount
  useEffect(() => {
    let active = true;
    const request = ++sequence.current;
    void commands.remote({ type: "read" }).then(
      (next) => {
        if (active && request === sequence.current) setSnapshot(next);
      },
      (reason: unknown) => {
        if (active && request === sequence.current)
          setError(reason instanceof Error ? reason.message : String(reason));
      },
    );
    return () => {
      active = false;
      sequence.current++;
    };
  }, [commands]);

  async function refresh() {
    if (!peer || !peer.connected || busy || disabled) return;
    const request = ++sequence.current;
    setSelected("");
    setRefreshedPeer("");
    onChange(null);
    setBusy(true);
    setError(null);
    try {
      await commands.remote({ type: "refresh", peerId: peer.peerId, authority: peer.authority });
      const next = await commands.remote({ type: "read" });
      if (request === sequence.current) {
        setSnapshot(next);
        setRefreshedPeer(peerKey);
      }
    } catch (reason) {
      if (request === sequence.current)
        setError(reason instanceof Error ? reason.message : String(reason));
    }
    if (request === sequence.current) setBusy(false);
  }

  return (
    <div className="space-y-3">
      <label className="block min-w-0 space-y-1 text-sm">
        <span>
          <T>Device</T>
        </span>
        <Select
          value={peerKey}
          disabled={disabled || busy}
          onValueChange={(value) => {
            setPeerKey(value ?? "");
            setSelected("");
            setRefreshedPeer("");
            onChange(null);
          }}
        >
          <SelectTrigger className="min-w-0">
            <SelectValue placeholder={gt`Choose a device`}>
              {peer ? `${peer.peerId} · ${peer.connected ? gt`Connected` : gt`Offline`}` : null}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup className="max-w-[calc(100vw-2rem)] break-all">
            {snapshot?.peers.map((p) => (
              <SelectItem
                key={JSON.stringify([p.peerId, p.authority])}
                value={JSON.stringify([p.peerId, p.authority])}
              >
                {p.peerId} · {p.connected ? <T>Connected</T> : <T>Offline</T>}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        {peer ? (
          <span className="block break-all text-xs text-muted-foreground">
            {peer.peerId} / {peer.authority}
          </span>
        ) : null}
      </label>
      <Button
        size="sm"
        variant="outline"
        disabled={disabled || busy || !peer?.connected}
        onClick={() => void refresh()}
      >
        <T>Refresh available bots</T>
      </Button>
      {peer && !peer.connected ? (
        <p className="text-xs text-muted-foreground">
          <T>This device is offline. You can choose from its last available list.</T>
        </p>
      ) : peer && refreshedPeer !== peerKey ? (
        <p className="text-xs text-muted-foreground">
          <T>Refresh this device's available bots before choosing one.</T>
        </p>
      ) : null}
      <label className="block min-w-0 space-y-1 text-sm">
        <span>
          <T>To bot</T>
        </span>
        <Select
          value={target ? selected : ""}
          disabled={
            disabled ||
            busy ||
            !peer ||
            !listings?.length ||
            (peer.connected && refreshedPeer !== peerKey)
          }
          onValueChange={(value) => {
            const listing = listings?.find((item) => item.publicationId === value);
            setSelected(listing?.publicationId ?? "");
            onChange(
              peer && listing
                ? {
                    peerId: peer.peerId,
                    authority: peer.authority,
                    publicationId: listing.publicationId,
                    botId: listing.botId,
                    label: listing.label,
                    connected: peer.connected,
                  }
                : null,
            );
          }}
        >
          <SelectTrigger className="min-w-0">
            <SelectValue placeholder={gt`Choose a published bot`}>
              {target?.label ?? null}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup className="max-w-[calc(100vw-2rem)] break-all">
            {listings?.map((item) => (
              <SelectItem key={item.publicationId} value={item.publicationId}>
                {item.label} ({item.botId} / {item.publicationId})
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        {target ? (
          <span className="block break-all text-xs text-muted-foreground">
            {target.botId} / {target.publicationId}
          </span>
        ) : null}
      </label>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
