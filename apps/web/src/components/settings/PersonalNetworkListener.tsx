import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { useGT } from "gt-react";
import { Input } from "../ui/input";

function isLoopbackAddress(host: string): boolean {
  const address = host
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
  if (isLocalLoopbackHost(address) || address.endsWith(".localhost")) return true;
  try {
    const canonical = new URL(
      `http://${address.includes(":") ? `[${address}]` : address}`,
    ).hostname.replace(/^\[|\]$/g, "");
    return isLocalLoopbackHost(canonical) || /^::ffff:7f[0-9a-f]{2}:/i.test(canonical);
  } catch {
    return false;
  }
}

export function defaultListenerHost(baseUrl: string | null): string {
  try {
    const host = new URL(baseUrl ?? "").hostname.replace(/^\[|\]$/g, "");
    if (isLoopbackAddress(host) || host === "0.0.0.0" || host === "::") return "";
    return /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":") ? host : "";
  } catch {
    return "";
  }
}

export function validListener(host: string, port: string): boolean {
  const address = host.trim().replace(/^\[|\]$/g, "");
  return (
    /^[a-zA-Z0-9.:-]+$/.test(address) &&
    !isLoopbackAddress(address) &&
    /^\d+$/.test(port) &&
    Number(port) >= 1 &&
    Number(port) <= 65535
  );
}

export function validGatewayAddress(host: string): boolean {
  const address = host.trim().replace(/^\[|\]$/g, "");
  return (
    /^[a-zA-Z0-9.:-]+$/.test(address) &&
    !isLoopbackAddress(address) &&
    address !== "0.0.0.0" &&
    address !== "::"
  );
}

export function PersonalNetworkListener({
  host,
  port,
  onHostChange,
  onPortChange,
}: {
  host: string;
  port: string;
  onHostChange: (value: string) => void;
  onPortChange: (value: string) => void;
}) {
  const gt = useGT();
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-[1fr_8rem]">
        <label className="block space-y-1 text-sm">
          <span>{gt`Listen address`}</span>
          <Input
            value={host}
            onChange={(event) => onHostChange(event.target.value)}
            placeholder={gt`Reachable local interface address`}
          />
        </label>
        <label className="block space-y-1 text-sm">
          <span>{gt`Listen port`}</span>
          <Input
            type="number"
            min={1}
            max={65535}
            value={port}
            onChange={(event) => onPortChange(event.target.value)}
          />
        </label>
      </div>
      <p className="text-xs text-muted-foreground">{gt`Choose an address on this machine that other machines can reach. Loopback addresses only accept connections from this machine.`}</p>
    </>
  );
}
