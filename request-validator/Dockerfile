# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5

WORKDIR /app

COPY request-validator/package.json request-validator/package-lock.json ./
RUN npm ci --omit=dev

COPY shared/error-response.mjs /shared/error-response.mjs
COPY shared/models-config.mjs /shared/models-config.mjs
COPY request-validator/index.js request-validator/healthcheck.js ./

USER node
CMD ["node", "index.js"]
