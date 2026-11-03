# ai-extractor viewer + CLI. Extraction data is not baked in: mount it at /extractions.
#   docker build -t ai-extractor .
#   docker run --rm -p 127.0.0.1:4317:4317 -v "$PWD/extractions:/extractions" \
#     -e AI_EXTRACTOR_REVIEWER="$(git config user.name)" --user "$(id -u):$(id -g)" ai-extractor
FROM node:26-slim

WORKDIR /app
ENV NODE_ENV=production \
    AI_EXTRACTOR_DIR=/extractions

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY bin ./bin
COPY src ./src
COPY viewer ./viewer
COPY schema ./schema
COPY main.js ./

VOLUME /extractions
EXPOSE 4317
USER node

# Any CLI command works: `docker run … ai-extractor validate <slug>`.
# 0.0.0.0 is needed inside the container; publish the port on 127.0.0.1 only (see above).
ENTRYPOINT ["node", "/app/bin/ai-extractor.js"]
CMD ["serve", "--host", "0.0.0.0", "--port", "4317", "--no-open"]
