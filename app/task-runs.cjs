'use strict';

class TaskRuns extends Map {
  start(id) {
    let finish;
    const done = new Promise((resolve) => {
      finish = resolve;
    });
    const run = {
      cancelled: false,
      submitted: false,
      controller: new AbortController(),
      done,
      finish,
    };
    this.set(id, run);
    return run;
  }

  cancel(id) {
    const run = this.get(id);
    if (!run) return null;
    run.cancelled = true;
    run.controller.abort();
    return run;
  }
}

module.exports = { TaskRuns };
