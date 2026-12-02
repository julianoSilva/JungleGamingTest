#!/bin/sh
set -eu
: "${KEYCLOAK_DB_PASSWORD:?Keycloak database password is required}"
psql --no-psqlrc --set=ON_ERROR_STOP=1 --set=keycloak_password="$KEYCLOAK_DB_PASSWORD" --dbname=postgres <<'SQL'
SELECT pg_advisory_lock(72401982);
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='keycloak' AND
      (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
    RAISE EXCEPTION 'Refusing an unexpectedly privileged existing keycloak role';
  END IF;
  IF EXISTS (SELECT FROM pg_database WHERE datname='keycloak' AND pg_get_userbyid(datdba)<>'keycloak') THEN
    RAISE EXCEPTION 'Refusing a keycloak database owned by another role';
  END IF;
END $$;
SELECT format('CREATE ROLE keycloak LOGIN NOINHERIT PASSWORD %L', :'keycloak_password')
  WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='keycloak') \gexec
SELECT format('ALTER ROLE keycloak LOGIN NOINHERIT PASSWORD %L', :'keycloak_password') \gexec
SELECT 'CREATE DATABASE keycloak OWNER keycloak'
  WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname='keycloak') \gexec
REVOKE CONNECT ON DATABASE keycloak FROM PUBLIC;
SELECT pg_advisory_unlock(72401982);
SQL
