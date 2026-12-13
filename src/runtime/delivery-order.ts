interface Route {
  platform?: unknown;
  installation?: unknown;
  office?: unknown;
  peer?: unknown;
  thread?: unknown;
}

export function deliveryOrder() {
  const tails = new Map<string, Promise<void>>();
  const pending = new Map<string, Promise<void>>();
  function run(id: string, route: Route, deliver: () => Promise<void>) {
    const queued = pending.get(id);
    if (queued) return queued;
    const { platform, installation, office, peer, thread } = route;
    const key = JSON.stringify([platform, installation, office, peer, thread]);
    const prior = tails.get(key) ?? Promise.resolve();
    const next = prior.then(deliver, deliver).finally(() => {
      pending.delete(id);
      if (tails.get(key) === next) tails.delete(key);
    });
    tails.set(key, next);
    pending.set(id, next);
    return next;
  }
  return { run, has: (id: string) => pending.has(id) };
}
