# bezbrowser 0.8.2

- Bridge server: the main thread no longer runs SQLite WAL checkpoints. Automatic checkpoints (fsync on the event loop thread) are disabled for browser.sqlite (wal_autocheckpoint=0); a worker thread (src/wal-checkpointer.mjs) runs PASSIVE checkpoints every 30 s (never TRUNCATE, which would block main-thread writes), skips a tick while a checkpoint is still in flight, and fails open with a one-minute restart throttle. Observed as the bridge main thread sitting in D state on jbd2_log_wait_commit for 1-3 minutes under disk load.
