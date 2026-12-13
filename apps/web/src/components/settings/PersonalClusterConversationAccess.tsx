import { useGT } from "gt-react";
import { Checkbox } from "../ui/checkbox";

export function PersonalClusterConversationAccess({
  checked,
  onChange,
  disabled = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const gt = useGT();
  return (
    <label className="flex items-start gap-2 text-sm">
      <Checkbox
        checked={checked}
        disabled={disabled}
        onCheckedChange={(value) => onChange(value)}
      />
      <span className="space-y-1">
        <span className="block font-medium">{gt`Allow cluster assistants to contact conversations on this machine`}</span>
        <span className="block text-xs text-muted-foreground">{gt`Assistants on other joined devices and future devices you approve can find, read and send messages to conversations here. Messages may start work and remain subject to the conversation's existing permissions and approvals.`}</span>
      </span>
    </label>
  );
}
