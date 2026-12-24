// Runs all Git work off the extension host's main thread, one request at a time.
const { parentPort, workerData } = require('worker_threads');
const { Store } = require('./core');

let store;
parentPort.on('message', ({ id, method, args }) => {
  try {
    store = store || new Store(workerData.root);
    parentPort.postMessage({ id, result: store[method](...args) });
  } catch (e) {
    parentPort.postMessage({ id, error: e.message });
  }
});
