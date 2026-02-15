#!/bin/bash

docker compose down -v
docker compose up -d
sleep 10
docker exec -u git gitea gitea admin user create --admin --username admin --password admin123 --email admin@localhost
