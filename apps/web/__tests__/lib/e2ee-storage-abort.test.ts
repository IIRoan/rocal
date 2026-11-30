import { afterEach, expect, it, jest } from "@jest/globals";
import { deleteStoredE2eeDevice } from "../../lib/e2ee-storage";

const original = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");

afterEach(() => {
  if (original) Object.defineProperty(globalThis, "indexedDB", original);
  else Reflect.deleteProperty(globalThis, "indexedDB");
});

function storage() {
  const operation = { result: undefined, onsuccess: () => undefined };
  const transaction = {
    error: new Error("The device-key transaction was aborted"),
    oncomplete: () => undefined,
    onabort: () => undefined,
    objectStore: () => ({ delete: () => operation }),
  };
  const database = { close: jest.fn(), transaction: () => transaction };
  const open = { result: database, onsuccess: () => undefined };
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: {
      open: () => {
        queueMicrotask(() => open.onsuccess());
        return open;
      },
    },
  });
  return { operation, transaction, database };
}

it("acknowledges a device-key write only after IndexedDB commits it", async () => {
  const { operation, transaction, database } = storage();
  let committed = false;
  const pending = deleteStoredE2eeDevice("user-test").then(() => {
    committed = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  operation.onsuccess();
  await Promise.resolve();
  expect(committed).toBe(false);
  transaction.oncomplete();
  await pending;
  expect(committed).toBe(true);
  expect(database.close).toHaveBeenCalled();
});

it("reports an aborted device-key write even after the individual request succeeded", async () => {
  const { operation, transaction } = storage();
  const pending = deleteStoredE2eeDevice("user-test");
  const rejected = expect(pending).rejects.toThrow("transaction was aborted");
  await Promise.resolve();
  await Promise.resolve();
  operation.onsuccess();
  transaction.onabort();
  await rejected;
});
