import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { EnvironmentId } from "@t3tools/contracts";
import { render } from "../../../test/render";
import { ClusterRouteChoice } from "./PersonalClusterMembers";

const select = vi.fn(async () => {});
vi.mock("../../connection/personalCluster", () => ({
  useClusterRouteChoice: () => ({ route: "cluster", select }),
}));

it("offers an explicit existing connection without switching automatically", async () => {
  await using _screen = await render(
    <ClusterRouteChoice environmentId={EnvironmentId.make("device-1")} />,
  );
  await userEvent.click(page.getByText("Connection details"));
  await expect
    .element(page.getByText(/After restart, the saved independent connection is preferred/))
    .toBeVisible();
  expect(select).not.toHaveBeenCalled();
  await userEvent.click(page.getByRole("button", { name: "Use existing connection" }));
  expect(select).toHaveBeenCalledExactlyOnceWith("direct");
});
