interface Route {
  platform?: unknown;
  installation?: unknown;
  office?: unknown;
  peer?: unknown;
  thread?: unknown;
}

interface PrivateRoute {
  platform: string;
  installation: string;
  privateOfficeId: string;
  privatePeerId: string;
  replyThreadId: string | null;
}
export function privateDeliveryRoute(a: PrivateRoute) {
  return {
    platform: a.platform,
    installation: a.installation,
    office: a.privateOfficeId,
    peer: a.privatePeerId,
    thread: a.replyThreadId,
  };
}

export function deliveryOrder() {
  const tails = new Map<string, Promise<void>>();
  const pending = new Map<string, Promise<void>>();
  function sequence(route: Route, deliver: () => Promise<void>) {
    const { platform, installation, office, peer, thread } = route;
    const key = JSON.stringify([platform, installation, office, peer, thread]);
    const prior = tails.get(key) ?? Promise.resolve();
    const next = prior.then(deliver, deliver).finally(() => {
      if (tails.get(key) === next) tails.delete(key);
    });
    tails.set(key, next);
    return next;
  }
  function run(id: string, route: Route, deliver: () => Promise<void>) {
    const queued = pending.get(id);
    if (queued) return queued;
    const next = sequence(route, deliver).finally(() => {
      pending.delete(id);
    });
    pending.set(id, next);
    return next;
  }
  return { run, sequence, has: (id: string) => pending.has(id) };
}
