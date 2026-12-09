-- The workbench's roles in its database, made as the platform's DBA makes them, and converged on every run: three base
-- roles that log in as nobody and hold no password (the migrator, which owns the database and its schema and which only
-- the release's migration Job acts as; the annotator, which every request acts as and which owns nothing and may create
-- nothing; the role that may only read the descriptors people set; and one role per service that records the DPoP proofs
-- it accepts, which may only insert and sweep them), and the issuer the secret store logs in as to issue each pod a login of its own, a member
-- of one base role, which the store drops when its lease ends (docs/DEPLOY.md § Credentials). And the development
-- OpenFGA's database, owned by its login `fga`, whose password only the store sets: OpenFGA connects as one fixed user,
-- the store's static role rotates that user's password on its schedule, and the password carries no expiry of its own.
--
-- Run by psql as the superuser, with the variables `database`, `migrator`, `annotator`, `reader`, `recorders` (the proof
-- recorders, comma-separated), `fga`, `issuer` and
-- `issuer_password_file`
-- (the issuer's password, which the secret store keeps and the Job read from it into a memory volume: never an
-- argument, which the process list would show). Requires PostgreSQL 16 or later (the grant options below).
\set ON_ERROR_STOP 1
\set issuer_password `cat :issuer_password_file`

SELECT format('CREATE ROLE %I NOLOGIN', name) FROM unnest(ARRAY[:'migrator', :'annotator', :'reader'] || string_to_array(:'recorders', ',')) AS name
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = name) \gexec
SELECT format('ALTER ROLE %I NOLOGIN PASSWORD NULL', name) FROM unnest(ARRAY[:'migrator', :'annotator', :'reader'] || string_to_array(:'recorders', ',')) AS name \gexec

-- The migrator owns the database, so its schema `public` (owned by the database's owner) is the migrator's to create
-- in, and the annotator may create nothing there. A database an earlier provisioning made is owned by the annotator; it
-- is given to the migrator here, and the migration Job moves what the annotator owns in it (`annotator.state.migrate`),
-- which needs the annotator's privileges: the migrator holds them, and the annotator none of the migrator's.
SELECT format('CREATE DATABASE %I OWNER %I', :'database', :'migrator')
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'database') \gexec
SELECT format('ALTER DATABASE %I OWNER TO %I', :'database', :'migrator') \gexec
SELECT format('GRANT %I TO %I WITH INHERIT TRUE, SET FALSE', :'annotator', :'migrator') \gexec
REVOKE CONNECT ON DATABASE postgres, template1 FROM PUBLIC;

-- OpenFGA's login: created with no password, which the store sets when it writes its static role. The store's rotation
-- sets the password alone (`ALTER ROLE ... WITH PASSWORD`), so an expiry left on the login would end every password it
-- sets: none is kept.
SELECT format('CREATE ROLE %I LOGIN', :'fga') WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'fga') \gexec
SELECT format('ALTER ROLE %I LOGIN VALID UNTIL %L', :'fga', 'infinity') \gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'fga', :'fga') WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'fga') \gexec
SELECT format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', :'fga') \gexec
SELECT format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', :'database') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO %I, %I, %I', :'database', :'migrator', :'annotator', :'reader') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'database', name) FROM unnest(string_to_array(:'recorders', ',')) AS name \gexec
-- A temporary table is an object its creator owns: the annotator and the reader create none (the schema's one, in
-- `annotator_declare_generated`, is made by the migration Job as the migrator), so only the migrator may.
SELECT format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', :'database') \gexec
SELECT format('GRANT TEMPORARY ON DATABASE %I TO %I', :'database', :'migrator') \gexec

-- The issuer creates and drops logins and sets OpenFGA's password: it holds ADMIN on the base roles, so a login it
-- creates may be made their member, and on OpenFGA's login, so the store's static role may set its password
-- (PostgreSQL 16 asks CREATEROLE and ADMIN for both; the store refuses to write a static role whose login its issuer
-- does not administer). INHERIT FALSE and SET FALSE keep its own sessions from acting as them, but ADMIN lets it grant
-- itself any of them again with SET TRUE and become it (PostgreSQL 17.6), so the issuer's password is in effect the
-- database owner's credential, as it is wherever a store issues leased logins. What limits it is where it lives: the
-- store generates and keeps it, only this Job's store role reads it (once, into memory), and no git, Secret or
-- environment holds it; its rotation is the store's operator's (docs/DEPLOY.md § Credentials).
SELECT format('CREATE ROLE %I LOGIN CREATEROLE NOINHERIT', :'issuer')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'issuer') \gexec
SELECT format('ALTER ROLE %I LOGIN CREATEROLE NOINHERIT PASSWORD %L', :'issuer', :'issuer_password') \gexec
SELECT format('GRANT %I, %I, %I, %I TO %I WITH ADMIN TRUE, INHERIT FALSE, SET FALSE', :'migrator', :'annotator', :'reader', :'fga', :'issuer') \gexec
SELECT format('GRANT %I TO %I WITH ADMIN TRUE, INHERIT FALSE, SET FALSE', name, :'issuer') FROM unnest(string_to_array(:'recorders', ',')) AS name \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'database', :'issuer') \gexec
