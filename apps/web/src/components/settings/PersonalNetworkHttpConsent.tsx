import { useGT } from "gt-react";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";

export function isNumericLanHttpPage(origin: string): boolean {
  try {
    const url = new URL(origin);
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return (
      url.protocol === "http:" &&
      host !== "127.0.0.1" &&
      host !== "::1" &&
      (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":"))
    );
  } catch {
    return false;
  }
}

export function PersonalNetworkHttpConsent({
  allowed,
  busy,
  canChange,
  onChange,
}: {
  allowed: boolean;
  busy: boolean;
  canChange: boolean;
  onChange: (allow: boolean) => void;
}) {
  const gt = useGT();
  return (
    <SettingsRow
      title={gt`Trusted LAN HTTP for this browser`}
      description={gt`This page and actions on member machines can be read or altered by others on this LAN because this connection is not encrypted.`}
    >
      <p className="mt-3 text-sm text-muted-foreground">
        {allowed
          ? gt`LAN HTTP access is on for this paired browser session.`
          : gt`Allow access only if you trust this LAN. This choice applies only to this paired browser session, not to other browsers or machine enrollment.`}
      </p>
      <Button
        className="mt-3"
        size="xs"
        variant={allowed ? "outline" : "default"}
        disabled={busy || !canChange}
        onClick={() => onChange(!allowed)}
      >
        {allowed ? gt`Turn off LAN HTTP access` : gt`Allow for this browser`}
      </Button>
    </SettingsRow>
  );
}
