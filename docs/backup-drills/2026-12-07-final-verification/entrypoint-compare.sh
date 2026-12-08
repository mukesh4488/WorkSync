#!/usr/bin/env bash
# Runs the same battery against the upstream pinned PostgreSQL image (which uses gosu) and the WorkSync image
# (su-exec as gosu) and prints both results side by side, so a difference in the official entrypoint's behaviour
# shows. Usage: entrypoint-compare.sh <upstream image> <worksync image>
set -u
UP="$1"; WS="$2"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/init"
cat > "$T/init/10-a.sql" <<'SQL'
CREATE TABLE init_sql(note text);
INSERT INTO init_sql VALUES ('sql script ran as ' || current_user);
SQL
cat > "$T/init/20-b.sh" <<'SH'
#!/bin/bash
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -c "CREATE TABLE init_sh(who text, home text, uid text); INSERT INTO init_sh VALUES ('$(id -un)', '$HOME', '$(id -u)');"
SH
chmod +x "$T/init/20-b.sh"
printf "CREATE TABLE init_gz(x int); INSERT INTO init_gz VALUES (1);\n" | gzip > "$T/init/30-c.sql.gz"
printf 'file-secret-pw' > "$T/pw"; chmod 644 "$T/pw"

battery() { # battery <label> <image>
  local label="$1" image="$2" c="cmp-$1-$$" v="cmpvol-$1-$$"
  echo "######## $label ($image)"
  docker rm -f "$c" >/dev/null 2>&1; docker volume rm -f "$v" >/dev/null 2>&1
  docker run -d --name "$c" -e POSTGRES_PASSWORD_FILE=/pw -e POSTGRES_USER=app -e POSTGRES_DB=appdb \
    -e POSTGRES_INITDB_ARGS="--data-checksums" -v "$v":/var/lib/postgresql/data \
    -v "$T/init":/docker-entrypoint-initdb.d:ro -v "$T/pw":/pw:ro "$image" -c max_connections=57 -c log_line_prefix='%p ' >/dev/null
  # the initialisation runs a temporary server first: wait for its end, then for the real one
  for i in $(seq 1 90); do docker logs "$c" 2>&1 | grep -q 'init process complete' && break; sleep 1; done
  for i in $(seq 1 90); do docker exec "$c" pg_isready -U app -d appdb -h 127.0.0.1 -q 2>/dev/null && break; sleep 1; done
  echo "-- ready: $(docker exec "$c" pg_isready -U app -d appdb)"
  echo "-- init logs (script lines): $(docker logs "$c" 2>&1 | grep -E '^/usr/local/bin/docker-entrypoint.sh: running' | sed 's/^.*running //' | tr '\n' ';')"
  echo "-- init results:"; for t in init_sql init_sh init_gz; do echo "   $t: $(docker exec "$c" psql -U app -d appdb -tAc "select * from $t" 2>&1 | tr '\n' '|')"; done
  echo "-- command-line args honoured (max_connections): $(docker exec "$c" psql -U app -d appdb -tAc 'show max_connections')"
  echo "-- checksums (initdb args): $(docker exec "$c" psql -U app -d appdb -tAc 'show data_checksums')"
  echo "-- password file honoured (password auth over TCP): $(docker exec -e PGPASSWORD=file-secret-pw "$c" psql -h 127.0.0.1 -U app -d appdb -tAc 'select 1' 2>&1)"
  echo "-- PID 1: $(docker exec "$c" sh -c 'tr "\0" " " < /proc/1/cmdline')"
  echo "-- PID 1 ids: $(docker exec "$c" sh -c 'grep -E "^(Uid|Gid|Groups|NoNewPrivs|CapEff)" /proc/1/status | tr "\n" " "')"
  echo "-- PID 1 environment (HOME USER LOGNAME PGDATA): $(docker exec -u postgres "$c" sh -c 'tr "\0" "\n" < /proc/1/environ | grep -E "^(HOME|USER|LOGNAME|PGDATA)=" | sort | tr "\n" " "')"
  echo "-- PID 1 umask: $(docker exec "$c" sh -c 'grep Umask /proc/1/status')"
  echo "-- PGDATA owner/mode: $(docker exec "$c" sh -c 'stat -c "%U:%G %a" /var/lib/postgresql/data'); entries not owned by postgres: $(docker exec "$c" sh -c 'find /var/lib/postgresql/data ! -user postgres | wc -l')"
  echo "-- postgres processes' users: $(docker exec "$c" sh -c 'ps -o user | grep -c "^postgres"') postgres-owned, $(docker exec "$c" sh -c 'ps -o user,args | grep -E "^root" | grep -c "[p]ostgres"') root-owned postgres processes"
  echo "-- user writes: $(docker exec -u postgres "$c" sh -c 'touch /var/lib/postgresql/data/probe && rm /var/lib/postgresql/data/probe && echo ok')"
  docker exec "$c" psql -U app -d appdb -qc "create table persist(a int); insert into persist values (1),(2)" >/dev/null
  local s e; s=$(date +%s%N); docker stop "$c" >/dev/null; e=$(date +%s%N)
  echo "-- docker stop: exit $(docker inspect "$c" --format '{{.State.ExitCode}}'), $(( (e-s)/1000000 )) ms; log: $(docker logs "$c" 2>&1 | grep -E 'received (fast|smart|immediate) shutdown|database system is shut down' | sed 's/^[^L]*LOG: *//' | tr '\n' ';')"
  docker start "$c" >/dev/null
  for i in $(seq 1 60); do docker exec "$c" pg_isready -U app -d appdb -q 2>/dev/null && break; sleep 1; done
  echo "-- restart on the same volume: rows=$(docker exec "$c" psql -U app -d appdb -tAc 'select count(*) from persist'); init scripts run again: $(docker logs "$c" 2>&1 | grep -c 'running /docker-entrypoint-initdb.d')"
  docker kill -s TERM "$c" >/dev/null; sleep 2
  echo "-- SIGTERM via kill: exit $(docker inspect "$c" --format '{{.State.ExitCode}}')"
  docker start "$c" >/dev/null
  for i in $(seq 1 60); do docker exec "$c" pg_isready -U app -d appdb -q 2>/dev/null && break; sleep 1; done
  docker kill -s QUIT "$c" >/dev/null; sleep 2
  echo "-- SIGQUIT (immediate shutdown) reaches PostgreSQL: $(docker logs "$c" 2>&1 | grep -c 'received immediate shutdown')"
  docker rm -f "$c" >/dev/null; docker volume rm -f "$v" >/dev/null
  echo "-- non-postgres command is run as given (id): $(docker run --rm --entrypoint '' "$image" id -un 2>&1)"
  echo "-- entrypoint run as the postgres user already (no privilege drop needed): $(docker run --rm --user postgres -e POSTGRES_PASSWORD=x "$image" sh -c 'id -un' 2>&1 | head -1)"
  echo "-- docker-entrypoint.sh sha256: $(docker run --rm --entrypoint sha256sum "$image" /usr/local/bin/docker-entrypoint.sh | cut -d' ' -f1)"
}
battery upstream "$UP"
battery worksync "$WS"
