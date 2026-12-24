# The notes demo as static files. Build context: the repository root.
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/sdk/package.json packages/sdk/
COPY packages/mcp/package.json packages/mcp/
COPY examples/notes/package.json examples/notes/
RUN npm ci
COPY packages/sdk packages/sdk
COPY examples/notes examples/notes
RUN cd examples/notes && npx vite build

FROM nginx:1.27-alpine
COPY --from=build /app/examples/notes/dist /usr/share/nginx/html
