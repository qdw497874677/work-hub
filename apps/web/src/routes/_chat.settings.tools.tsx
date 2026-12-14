import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { ToolsSettingsPanel } from "../components/settings/ToolsSettingsPanel";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../components/settings/settingsLayout";
import { Button } from "../components/ui/button";
import { usePrimaryEnvironmentId } from "../state/environments";

function ToolsSettingsRoute() {
  const gt = useGT();
  const navigate = useNavigate();
  const { environment, search } = useSettingsScope();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentId = search.machine ?? environment?.environmentId ?? primaryEnvironmentId;
  // Older servers still support the native MCP editor, but not the asset RPCs.
  if (environment?.serverConfig && !environment.serverConfig.environment.capabilities.assetCenter) {
    return <ToolsSettingsPanel />;
  }
  return (
    <SettingsPageContainer>
      <SettingsSection title={gt`Asset center`}>
        <SettingsRow
          title={gt`Asset center`}
          description={gt`Manage Skills and MCP servers in the asset center.`}
          control={
            <Button
              size="sm"
              variant="outline"
              disabled={!environmentId}
              onClick={() =>
                void navigate({
                  to: "/assets",
                  search: { env: environmentId ?? undefined, project: undefined },
                })
              }
            >
              <T>Open asset center</T>
            </Button>
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/tools")({ component: ToolsSettingsRoute });
