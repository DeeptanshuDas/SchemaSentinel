CREATE UNIQUE INDEX IF NOT EXISTS job_identity ON "MigrationJob"(night,"candidateId");
CREATE UNIQUE INDEX IF NOT EXISTS checkpoint_generation ON "WorkflowCheckpoint"(logical,generation);
CREATE INDEX IF NOT EXISTS queue_status ON "WorkflowRun"(night,status,lease);
CREATE INDEX IF NOT EXISTS nightly_events ON "RunEvent"(night,created,id);
CREATE INDEX IF NOT EXISTS journal_by_run ON "ActionJournal"(logical,status);
CREATE INDEX IF NOT EXISTS experiment_run ON "Experiment"(logical);
