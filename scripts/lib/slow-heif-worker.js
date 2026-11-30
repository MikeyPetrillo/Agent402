// A stand-in HEIC worker for scripts/test-image-heic.js: it waits 300 ms (a
// slow but in-deadline decode), then runs the real worker
// (src/tools/image-heif-worker.js), which reads the same workerData.
setTimeout(() => import(new URL("../../src/tools/image-heif-worker.js", import.meta.url)), 300);
