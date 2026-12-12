import { expect, test } from "bun:test";
import { LoginThrottle, SessionStore } from "./auth.ts";

test("session store evicts the oldest session once the cap is reached", () => {
  const s = new SessionStore(60_000, () => 0, 3);
  const ids = ["a", "b", "c", "d"].map(name => s.create(name));
  expect(s.lookup(ids[0]!)).toBeNull();
  expect(ids.slice(1).map(id => s.lookup(id))).toEqual(["b", "c", "d"]);
});

test("login throttle blocks after repeated failures and recovers when the window passes", () => {
  let t = 0;
  const throttle = new LoginThrottle(() => t, 3, 60_000);
  for (let i = 0; i < 3; i++) {
    expect(throttle.retryAfterS()).toBe(0);
    throttle.recordFailure();
    t += 1_000;
  }
  expect(throttle.retryAfterS()).toBeGreaterThan(0);
  t += 60_000;
  expect(throttle.retryAfterS()).toBe(0);
});
