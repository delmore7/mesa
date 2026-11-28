FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY . .
ARG VITE_API_BASE=""
ENV VITE_API_BASE=${VITE_API_BASE}
RUN npm ci && npm run build -w @workflow/pc

FROM nginx:1.27-alpine
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/pc/dist /usr/share/nginx/html
EXPOSE 80
