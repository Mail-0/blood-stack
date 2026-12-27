CREATE TABLE IF NOT EXISTS activity_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    note_id TEXT NOT NULL,
    actor_user TEXT NOT NULL,
    summary TEXT NOT NULL
);
