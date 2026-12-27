// The owner of the common database closes it only after every Fastify
// shutdown hook (including mail) and the one scheduled worker have settled.
export async function listenPrivate(listeners, startWorker, closePool, signal) {
  let stopWorker;
  let closing;
  async function close() {
    const work = listeners.map(({ app }) => Promise.resolve().then(() => app.close()));
    if (stopWorker) work.push(Promise.resolve().then(stopWorker));
    const results = await Promise.allSettled(work);
    await closePool();
    const failure = results.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
  }
  const stop = () => (closing ??= close());
  try {
    for (const { app, host, port } of listeners) {
      signal?.throwIfAborted();
      await app.listen({ host, port });
    }
    signal?.throwIfAborted();
    stopWorker = startWorker?.();
    return stop;
  } catch (error) {
    await stop();
    throw error;
  }
}
