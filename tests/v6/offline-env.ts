// The config module reads provider URLs from the environment when it is first
// imported, and DummyDexHelper refuses to start without one. The encoding
// tests never touch the network, so any URL will do. Import this file before
// anything from `src`.
for (const network of [1, 42161]) {
  const key = `HTTP_PROVIDER_${network}`;
  process.env[key] = process.env[key] ?? 'http://127.0.0.1:1';
}

export {};
