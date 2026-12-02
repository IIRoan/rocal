import { afterEach, beforeEach, expect, it } from "@jest/globals";
import {
  deleteRecoverableE2eeDevices,
  markStoredEventContentBound,
  putStoredE2eeDevice,
  rememberStoredDeviceEnvelopeSalt,
  type StoredE2eeDeviceRecord,
} from "@/lib/e2ee-storage";

type FakeRequest = { result: unknown; onsuccess: (() => void) | null; onupgradeneeded: (() => void) | null };

let disk = new Map<string, Record<string, unknown>>();
let writeLock: Promise<void> = Promise.resolve();
const previous = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");

function request(): FakeRequest {
  return { result: undefined, onsuccess: null, onupgradeneeded: null };
}

/** Readwrite transactions run one at a time, like IndexedDB's scope locking; reads see committed data. */
function transaction(_store: string, mode: IDBTransactionMode) {
  let release = () => {};
  const ready = mode === "readwrite" ? writeLock : Promise.resolve();
  if (mode === "readwrite") writeLock = new Promise((resolve) => (release = resolve));
  let pending = 0;
  const tx = {
    oncomplete: null as (() => void) | null,
    onerror: null as (() => void) | null,
    onabort: null as (() => void) | null,
    objectStore: () => store,
  };
  const settle = () =>
    setTimeout(() => {
      if (pending > 0) return;
      release();
      tx.oncomplete?.();
    }, 0);
  const run = (operation: () => unknown) => {
    const result = request();
    pending += 1;
    ready
      .then(() => new Promise((resolve) => setTimeout(resolve, 0)))
      .then(() => {
        result.result = operation();
        result.onsuccess?.();
        pending -= 1;
        settle();
      });
    return result;
  };
  const store = {
    get: (key: string) => run(() => structuredClone(disk.get(key))),
    getAll: () => run(() => [...disk.values()].map((value) => structuredClone(value))),
    put: (value: Record<string, unknown>) => run(() => disk.set(String(value.userId), structuredClone(value))),
    delete: (key: string) => run(() => disk.delete(key)),
  };
  return tx;
}

beforeEach(() => {
  disk = new Map([["user-1", { userId: "user-1", deviceId: "device-1" }]]);
  writeLock = Promise.resolve();
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: {
      open() {
        const result = request();
        queueMicrotask(() => {
          result.result = { close() {}, transaction };
          result.onsuccess?.();
        });
        return result;
      },
    },
  });
});

afterEach(() => {
  if (previous) Object.defineProperty(globalThis, "indexedDB", previous);
  else Reflect.deleteProperty(globalThis, "indexedDB");
});

it("keeps both concurrent updates of the device record", async () => {
  await Promise.all([
    rememberStoredDeviceEnvelopeSalt("user-1", "device-1", "salt"),
    markStoredEventContentBound("user-1"),
  ]);

  expect(disk.get("user-1")).toEqual({
    userId: "user-1",
    deviceId: "device-1",
    envelopeSalt: "salt",
    eventContentBound: true,
  });
});

it("never writes back a stale record when sign-out cleanup overlaps an envelope update", async () => {
  disk.set("user-1", { userId: "user-1", deviceId: "device-1", eventContentBound: true });

  await Promise.all([
    deleteRecoverableE2eeDevices(),
    rememberStoredDeviceEnvelopeSalt("user-1", "device-1", "salt"),
  ]);

  expect(disk.get("user-1")).toEqual({ userId: "user-1", deviceId: "device-1", envelopeSalt: "salt" });
});

it("keeps a binding marker committed by another tab while replacing the device", async () => {
  const record: StoredE2eeDeviceRecord = {
    userId: "user-1", deviceId: "replacement", publicKey: "local-key",
    privateKey: { algorithm: { name: "AES-GCM" }, type: "secret", extractable: false, usages: ["encrypt", "decrypt"] },
    wrappedAccountKey: "synthetic-root-wrap", wrappedSearchKey: "synthetic-search-wrap",
    wrapAlgorithm: "AES-GCM-256-LOCAL-v2", keyVersion: 2,
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
  await Promise.all([markStoredEventContentBound(record.userId), putStoredE2eeDevice(record)]);
  expect(disk.get(record.userId)).toMatchObject({ deviceId: "replacement", eventContentBound: true });
});
