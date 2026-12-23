#!/usr/bin/env bash
set -u
export COMPOSE_FILE=docker-compose.yml:scripts/docker-compose.slowdb.yml

echo "== Scénario 2 : base volontairement lente (25 s)"
date
docker compose down > /dev/null 2>&1
docker compose up -d --build > /dev/null 2>&1 &

sleep 10
echo
echo "== T+10s : la base démarre, l'API ne doit PAS encore tourner"
docker compose ps -a
echo "-- logs db :"
docker compose logs db --tail=5

sleep 30
echo
echo "== T+40s : la base est healthy, l'API a démarré ensuite"
docker compose ps -a
echo "-- logs backend :"
docker compose logs backend --tail=10
echo "-- nombre de redémarrages du backend (0 = pas de boucle de crash) :"
docker inspect -f '{{.RestartCount}}' "$(docker compose ps -a -q backend)"
echo "-- health :"
curl -s http://localhost:3000/health
echo
