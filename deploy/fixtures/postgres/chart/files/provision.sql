-- The workbench's roles in its database, made as the platform's DBA makes them, and converged on every run: two base
-- roles that log in as nobody and hold no password (the database's owner, and the role that may only read the
-- descriptors people set), and the issuer the secret store logs in as to issue each pod a login of its own, a member
-- of one base role, which the store drops when its lease ends (docs/DEPLOY.md § Credentials). And the development
-- OpenFGA's database, owned by its login `fga`, whose password only the store sets: OpenFGA connects as one fixed user,
-- so the store rotates that user's password, valid until its lease ends, in place of issuing a login per lease.
--
-- Run by psql as the superuser, with the variables `database`, `owner`, `reader`, `fga`, `issuer` and `issuer_password_file`
-- (the issuer's password, which the secret store keeps and the Job read from it into a memory volume: never an
-- argument, which the process list would show). Requires PostgreSQL 16 or later (the grant options below).
\set ON_ERROR_STOP 1
\set issuer_password `cat :issuer_password_file`

SELECT format('CREATE ROLE %I NOLOGIN', name) FROM unnest(ARRAY[:'owner', :'reader']) AS name
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = name) \gexec
SELECT format('ALTER ROLE %I NOLOGIN PASSWORD NULL', name) FROM unnest(ARRAY[:'owner', :'reader']) AS name \gexec

SELECT format('CREATE DATABASE %I OWNER %I', :'database', :'owner')
 WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'database') \gexec
REVOKE CONNECT ON DATABASE postgres, template1 FROM PUBLIC;

-- OpenFGA's login: created with no password, which the store sets at its first rotation.
SELECT format('CREATE ROLE %I LOGIN', :'fga') WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'fga') \gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'fga', :'fga') WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'fga') \gexec
SELECT format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', :'fga') \gexec
SELECT format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', :'database') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO %I, %I', :'database', :'owner', :'reader') \gexec

-- The issuer creates and drops logins and sets OpenFGA's password: it holds ADMIN on the base roles, so a login it
-- creates may be made their member, and on OpenFGA's login, so it may set its password (PostgreSQL 16 asks CREATEROLE
-- and ADMIN for both). INHERIT FALSE and SET FALSE keep its own sessions from acting as them, but ADMIN lets it grant
-- itself any of them again with SET TRUE and become it (PostgreSQL 17.6), so the issuer's password is in effect the
-- database owner's credential, as it is wherever a store issues leased logins. What limits it is where it lives: the
-- store generates and keeps it, only this Job's store role reads it (once, into memory), and no git, Secret or
-- environment holds it; its rotation is the store's operator's (docs/DEPLOY.md § Credentials).
SELECT format('CREATE ROLE %I LOGIN CREATEROLE NOINHERIT', :'issuer')
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'issuer') \gexec
SELECT format('ALTER ROLE %I LOGIN CREATEROLE NOINHERIT PASSWORD %L', :'issuer', :'issuer_password') \gexec
SELECT format('GRANT %I, %I, %I TO %I WITH ADMIN TRUE, INHERIT FALSE, SET FALSE', :'owner', :'reader', :'fga', :'issuer') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'database', :'issuer') \gexec
