import { useTestDb } from '@pixel-media-library/db/testing';

// Loaded before the command in tests (`node --import`): its database is the one the test started, and a
// request to any other machine fails.
useTestDb(process.env.TEST_DB_ENDPOINT!);
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname !== '127.0.0.1') throw new Error(`Tests may not reach ${url.hostname}`);
  return realFetch(input, init);
};
