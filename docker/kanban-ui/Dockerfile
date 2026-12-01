FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a AS build
WORKDIR /app
COPY apps/kanban-web/package*.json ./
RUN npm ci --ignore-scripts
COPY apps/kanban-web/ ./
RUN npm run typecheck && npm test && npm run build

FROM nginx:stable-alpine@sha256:8eb04fe3b385090e9aa02961f77398ad09b6bf33ab07f6669a5bb7acce22c0d3
COPY docker/kanban-ui/nginx.conf /etc/nginx/nginx.conf
COPY --from=build /app/dist/ /usr/share/nginx/html/
USER 101:101
ENTRYPOINT ["nginx"]
CMD ["-g", "daemon off;"]
