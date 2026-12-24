const { Worker } = require('worker_threads');
const path = require('path');

// Promise-based calls to the Store living in the worker.
function createClient(root) {
  const waiting = new Map();
  let next = 0;
  let worker;

  const fail = (reason) => {
    for (const { reject } of waiting.values()) reject(new Error(reason));
    waiting.clear();
    worker = undefined; // a new one starts on the next call
  };

  const start = () => {
    worker = new Worker(path.join(__dirname, 'worker.js'), { workerData: { root } });
    worker.on('message', ({ id, result, error }) => {
      const request = waiting.get(id);
      waiting.delete(id);
      if (error) request?.reject(new Error(error));
      else request?.resolve(result);
    });
    worker.on('error', (e) => fail(e.message));
    worker.on('exit', () => fail('The background worker stopped.'));
  };

  return {
    call(method, ...args) {
      if (!worker) start();
      return new Promise((resolve, reject) => {
        waiting.set(++next, { resolve, reject });
        worker.postMessage({ id: next, method, args });
      });
    },
    dispose() {
      worker?.removeAllListeners('exit');
      worker?.terminate();
    },
  };
}

module.exports = { createClient };
