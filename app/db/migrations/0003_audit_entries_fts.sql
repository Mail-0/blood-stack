CREATE VIRTUAL TABLE IF NOT EXISTS audit_entries_fts USING fts5(source_actor, source_key, summary, user, content='audit_entries', content_rowid='id');

CREATE TRIGGER IF NOT EXISTS audit_entries_fts_ai AFTER INSERT ON audit_entries BEGIN
    INSERT INTO audit_entries_fts(rowid, source_actor, source_key, summary, user) VALUES (new.id, new.source_actor, new.source_key, new.summary, new.user);
END;

CREATE TRIGGER IF NOT EXISTS audit_entries_fts_ad AFTER DELETE ON audit_entries BEGIN
    INSERT INTO audit_entries_fts(audit_entries_fts, rowid, source_actor, source_key, summary, user) VALUES ('delete', old.id, old.source_actor, old.source_key, old.summary, old.user);
END;

CREATE TRIGGER IF NOT EXISTS audit_entries_fts_au AFTER UPDATE ON audit_entries BEGIN
    INSERT INTO audit_entries_fts(audit_entries_fts, rowid, source_actor, source_key, summary, user) VALUES ('delete', old.id, old.source_actor, old.source_key, old.summary, old.user);
    INSERT INTO audit_entries_fts(rowid, source_actor, source_key, summary, user) VALUES (new.id, new.source_actor, new.source_key, new.summary, new.user);
END;

INSERT INTO audit_entries_fts(audit_entries_fts) VALUES ('rebuild');
