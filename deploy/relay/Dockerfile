FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY relay/index.ts relay/
COPY server/ws.ts server/
COPY dist/ dist/
ENV ORCA_RELAY_BIND=0.0.0.0 PORT=8787 ORCA_RELAY_TRUST_PROXY=1
USER node
EXPOSE 8787
CMD ["node", "--disable-warning=ExperimentalWarning", "relay/index.ts"]
