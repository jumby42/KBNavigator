// The gate starts before authentication and spans protected reads and writes.
// Streams release at headers and are explicitly closed on authorization changes.
function accountRequestGate() {
  let tail = Promise.resolve();
  function reserve() {
    const previous = tail;
    let release;
    tail = new Promise((resolve) => { release = resolve; });
    return { previous, release };
  }

  const middleware = async (req, res, next) => {
    if (!req.path.toLowerCase().startsWith("/api/")) return next();
    const { previous, release } = reserve();
    let unlock = release;
    res.once("finish", () => unlock());
    // A disconnect alone does not cancel work already running in a handler.
    const end = res.end;
    res.end = function (...args) {
      try {
        return end.apply(this, args);
      } finally {
        unlock();
      }
    };
    const flush = res.flushHeaders;
    res.flushHeaders = function (...args) {
      const result = flush.apply(this, args);
      if (String(res.getHeader("Content-Type")).startsWith("text/event-stream")) unlock();
      return result;
    };
    await previous;
    if (req.aborted || res.destroyed) {
      unlock();
      return;
    }
    req.receiveOutsideAccountGate = async (receive) => {
      unlock();
      try {
        return await receive();
      } finally {
        const nextReservation = reserve();
        unlock = nextReservation.release;
        await nextReservation.previous;
        if (req.aborted || res.destroyed) unlock();
      }
    };
    next();
  };

  middleware.exclusive = async (task) => {
    const { previous, release } = reserve();
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  };
  middleware.drain = () => tail;
  return middleware;
}

module.exports = { accountRequestGate };
