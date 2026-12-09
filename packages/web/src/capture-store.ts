import type { CaptureRecord, CaptureStore } from './capture-queue';

const storeName = 'items';

export function indexedCaptureStore(factory: IDBFactory): CaptureStore {
  let database: Promise<IDBDatabase> | undefined;
  function open() {
    if (database) return database;
    database = new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open('freedms-capture', 1);
      request.onupgradeneeded = () => request.result.createObjectStore(storeName, {keyPath: 'captureId'});
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); database = undefined; };
        resolve(db);
      };
      request.onerror = () => { database = undefined; reject(request.error); };
    });
    return database;
  }
  return {
    async list() {
      const db = await open();
      return new Promise<CaptureRecord[]>((resolve, reject) => {
        const transaction = db.transaction(storeName, 'readonly');
        const request = transaction.objectStore(storeName).getAll();
        transaction.oncomplete = () => resolve(request.result);
        transaction.onabort = () => reject(transaction.error);
      });
    },
    async edit(change) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const transaction = db.transaction(storeName, 'readwrite');
        const store = transaction.objectStore(storeName);
        const request = store.getAll();
        let result: ReturnType<typeof change>['result'];
        request.onsuccess = () => {
          try {
            const edit = change(request.result);
            result = edit.result;
            for (const item of edit.put ?? []) store.put(item);
            for (const id of edit.remove ?? []) store.delete(id);
          } catch (error) {
            transaction.abort();
            reject(error);
          }
        };
        transaction.oncomplete = () => resolve(result);
        transaction.onabort = () => reject(transaction.error);
      });
    },
  };
}
