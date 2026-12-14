import { createFileRoute } from "@tanstack/react-router";
import { PersonalClusterPage } from "../components/settings/PersonalClusterSettings";
import { SettingsPageContainer } from "../components/settings/settingsLayout";

function MyDevicesRoute() {
  return (
    <SettingsPageContainer>
      <PersonalClusterPage />
    </SettingsPageContainer>
  );
}

export const Route = createFileRoute("/_chat/settings/my-devices")({
  component: MyDevicesRoute,
});
