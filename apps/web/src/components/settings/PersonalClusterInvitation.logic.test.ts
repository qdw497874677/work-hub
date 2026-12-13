import { expect, it } from "vite-plus/test";
import { parseClusterInvitation } from "./PersonalClusterInvitation";

it("accepts only a private cluster link or a legacy capsule", () => {
  expect(parseClusterInvitation("work-hub://cluster/join#abc_123")).toBe("abc_123");
  expect(parseClusterInvitation("work-hub-dev://cluster/join#abc_123")).toBe("abc_123");
  expect(parseClusterInvitation("work-hub://cluster/join?x=1#abc_123")).toBeNull();
  expect(parseClusterInvitation("work-hub://cluster/join#")).toBeNull();
  expect(parseClusterInvitation("workhub://cluster/join#abc_123")).toBe("abc_123");
  expect(parseClusterInvitation("abc_123")).toBe("abc_123");
  expect(parseClusterInvitation("https://example.com/#abc_123")).toBeNull();
  expect(parseClusterInvitation("workhub://cluster/join?x=1#abc_123")).toBeNull();
});
