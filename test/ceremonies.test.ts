import { describe, expect, it } from "vitest";
import { CeremonyStore } from "../src/server/auth/ceremonies.js";

const login = (expiresAt = Date.now() + 60_000) => ({ kind: "login" as const, challenge: "c", expiresAt });

describe("CeremonyStore", () => {
  it("is single use and checks the kind", () => {
    const store = new CeremonyStore(10);
    const id = store.start(login());
    expect(store.take(id, "register")).toBeNull();
    const again = store.start(login());
    expect(store.take(again, "login")).toMatchObject({ challenge: "c" });
    expect(store.take(again, "login")).toBeNull();
  });

  it("drops expired ceremonies", () => {
    const store = new CeremonyStore(10);
    expect(store.take(store.start(login(Date.now() - 1)), "login")).toBeNull();
  });

  it("evicts only the oldest ceremonies when full, so a flood cannot reset everyone at once", () => {
    const store = new CeremonyStore(3);
    const ids = [1, 2, 3, 4, 5].map(() => store.start(login()));
    expect(store.size).toBe(3);
    expect(store.take(ids[0], "login")).toBeNull();
    expect(store.take(ids[1], "login")).toBeNull();
    expect(store.take(ids[4], "login")).not.toBeNull();
    expect(store.take(ids[2], "login")).not.toBeNull();
  });
});
