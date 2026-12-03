# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
RUN apk add --no-cache procps
WORKDIR /app
COPY waker/package.json waker/package-lock.json* ./
RUN npm ci --omit=dev
RUN mkdir -p /shared
COPY shared/error-response.mjs /shared/error-response.mjs
COPY shared/models-config.mjs /shared/models-config.mjs
COPY shared/workloads-config.mjs /shared/workloads-config.mjs
COPY waker/index.js waker/admin.js waker/gpu-monitor.js waker/external-workloads.js waker/weights.js waker/caches.js ./
CMD ["node","index.js"]
