# Imagen de producción del Consultorio Médico San Rafael para Google Cloud Run
# Alpine 3.22 fijo: trae postgresql16-client en el repositorio principal (en 3.23 pasó a "community")
FROM node:24-alpine3.22

ENV NODE_ENV=production \
    PORT=8080

WORKDIR /app

# Cliente de PostgreSQL 16 (misma versión que Cloud SQL) para el módulo de Respaldo:
# pg_dump genera el .sql y psql lo restaura. La compilación falla si no quedan instalados.
RUN apk add --no-cache postgresql16-client \
    && /usr/libexec/postgresql16/pg_dump --version \
    && /usr/libexec/postgresql16/psql --version
ENV PG_BIN_DIR=/usr/libexec/postgresql16

# Instalar solo dependencias de producción (capa cacheada si package*.json no cambia)
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Código de la aplicación (ver .dockerignore: no se copian .env, scripts de prueba ni node_modules)
COPY src ./src
COPY public ./public

# Ejecutar sin privilegios de root
USER node

EXPOSE 8080
CMD ["node", "src/server.js"]
