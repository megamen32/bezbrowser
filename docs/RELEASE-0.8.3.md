# bezbrowser 0.8.3

- Bridge server: the main thread no longer calls fsync on browser.sqlite files. Every main-thread connection (LeaseStore, PageScriptStore) is opened through src/browser-db.mjs with synchronous=OFF and wal_autocheckpoint=0. Previously PageScriptStore opened a second connection without pragmas, so it ran synchronous=FULL with the default auto-checkpoint, and the main thread still fsynced WAL headers when reusing the WAL after a worker checkpoint. strace showed the main thread in D state on jbd2_log_wait_commit (up to 3 minutes) under disk load.
- Only the checkpointer worker (src/wal-checkpoint-worker.mjs, synchronous=FULL) fsyncs the WAL and database.
- Trade-off: after a power loss, writes made after the last checkpoint (at most about 30 s) may be lost. A process crash loses nothing.
