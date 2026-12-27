CREATE TABLE IF NOT EXISTS audit_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_actor TEXT NOT NULL,
    source_key TEXT NOT NULL,
    summary TEXT NOT NULL,
    user TEXT NOT NULL
);
