# Una sola etapa: no hay paso de compilación ni una sola dependencia de npm que instalar, así que
# no hay nada que separar. La imagen se construye en segundos incluso en la Raspberry.
FROM node:24-bookworm-slim

WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
ENV DATABASE_PATH=/app/data/pmd.sqlite

RUN mkdir -p /app/data && chown node:node /app/data

# Se copian directorios concretos y no "." para que ni las pruebas ni los scripts de despliegue
# acaben dentro de la imagen.
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node compartido ./compartido
COPY --chown=node:node publico ./publico

USER node
EXPOSE 3000
CMD ["node", "src/server.mjs"]
