import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import {
  defaultListenerHost,
  PersonalNetworkListener,
  validGatewayAddress,
  validListener,
} from "./PersonalNetworkListener";

it("defaults only a non-loopback primary IP and requires a reachable listener", () => {
  expect(defaultListenerHost("http://192.168.1.4:3788")).toBe("192.168.1.4");
  expect(defaultListenerHost("http://[fd00::4]:3788")).toBe("fd00::4");
  expect(defaultListenerHost("http://localhost:3788")).toBe("");
  expect(defaultListenerHost("http://127.0.0.1:3788")).toBe("");
  expect(defaultListenerHost("http://box.local:3788")).toBe("");
  expect(validListener("127.0.0.1", "43173")).toBe(false);
  expect(validListener("localhost", "43173")).toBe(false);
  expect(validListener("::ffff:127.0.0.1", "43173")).toBe(false);
  expect(validListener("127.1", "43173")).toBe(false);
  expect(validListener("", "43173")).toBe(false);
  expect(validListener("192.168.1.4", "43173")).toBe(true);
  expect(validListener("192.168.1.4", "65536")).toBe(false);
  expect(validGatewayAddress("127.0.0.1")).toBe(false);
  expect(validGatewayAddress("0.0.0.0")).toBe(false);
  expect(validGatewayAddress("gateway.local")).toBe(true);
});

it("provides editable listener address and port", async () => {
  const change = vi.fn();
  await using _screen = await render(
    <PersonalNetworkListener host="" port="43173" onHostChange={change} onPortChange={() => {}} />,
  );
  await userEvent.type(page.getByRole("textbox", { name: "Listen address" }), "1");
  expect(change).toHaveBeenCalledWith("1");
  await expect.element(page.getByText(/Loopback addresses only accept connections/)).toBeVisible();
});
