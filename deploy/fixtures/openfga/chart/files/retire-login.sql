-- Run by the release's pre-delete hook (`templates/retire-login.yaml`) as the login itself, on the password the store
-- last set: a role may change its own password, so the login ends with no password and no credential the store issued
-- for it logs in again. The store's static role, deleted when its client entry stops declaring it, leaves the login as
-- it was, and it carries no expiry of its own (the PostgreSQL fixture's provision.sql), so this is its end.
ALTER ROLE CURRENT_USER PASSWORD NULL;
