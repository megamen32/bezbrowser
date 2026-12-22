# bezbrowser 0.8.1

- Bridge server: SQLite receipts use WAL with synchronous=NORMAL; with FULL every command committed with an fsync on the event loop thread, and on a busy disk the bridge stopped answering for 2-3 minutes (main thread in D state on jbd2_log_wait_commit), so extensions dropped off (#66).
- Bridge server: finished command receipts older than 3 days are pruned in small batches (the table had grown to 1.55M rows, 1.66 GB) (#66).
