# Licensed under AGPL-3.0-or-later with additional terms: see LICENSE and NOTICE.
FROM python:3.12-alpine@sha256:c5ba3deef00c7758561a0f03c26f44f10589263d40e732b8748e0d1f38f6dd89

WORKDIR /app

RUN apk add --no-cache curl

RUN pip install --no-cache-dir fastapi==0.115.6 httpx==0.28.1 uvicorn==0.34.0

COPY proxy.py .

EXPOSE 9000

CMD ["uvicorn", "proxy:app", "--host", "0.0.0.0", "--port", "9000"]
