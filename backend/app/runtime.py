"""Holds references to long-lived background services (watcher, scheduler)."""
watcher_instance = None
gdrive_watcher_instance = None
mailbox_watcher_instance = None

# The APScheduler instance, when this worker is the background leader (R4).
scheduler_instance = None

# Leadership over the background services. Only the leader holds watchers and
# the scheduler; every other worker serves HTTP and stands by to take over.
background_services = None
