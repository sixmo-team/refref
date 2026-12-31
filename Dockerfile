# Build only on the admitted, networkless builder. Each digest and the
# read-only `admission` context come from the external verifier, not the PR.
ARG NODE_SHA256
ARG NGINX_SHA256
ARG VERIFIER_SHA256
FROM node@sha256:${NODE_SHA256} AS runtime
ENV NODE_ENV=production BETTER_AUTH_TELEMETRY=false DO_NOT_TRACK=1 NEXT_TELEMETRY_DISABLED=1
USER node

FROM local/refref-verifier@sha256:${VERIFIER_SHA256} AS dependencies
ENV PATH=/admission/tools:/opt/refref/bin:/usr/bin:/bin CI=true NEXT_TELEMETRY_DISABLED=1 TURBO_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1 BETTER_AUTH_TELEMETRY=false COREPACK_ENABLE_NETWORK=0 NPM_CONFIG_USERCONFIG=/dev/null
WORKDIR /repo
COPY --chown=1000:1000 . .
USER 1000:1000
RUN --network=none --mount=type=bind,from=admission,target=/admission,ro \
    /opt/refref/bin/node /opt/refref/scripts/supply.mjs && \
    /admission/tools/pnpm install --offline --frozen-store --frozen-lockfile --ignore-scripts \
      --store-dir=/admission/store --cache-dir=/admission/store/cache --pm-on-fail=error

FROM dependencies AS private-build
ARG REFREF_SITE_ORIGIN
ARG VITE_DOCS_ORIGIN=${REFREF_SITE_ORIGIN}
ARG VITE_COMMUNITY_URL
ARG VITE_REFREF_LOCAL_DIAGNOSTICS=false
ARG VITE_CONSOLE_INVITE_ENABLED=false
ARG VITE_REFREF_SOURCE_OFFER=false
ARG VITE_REFREF_SIGNUP_FIXTURE=false
ARG VITE_DISABLE_SIGN_UP=true
ARG CLASSIC_API_ORIGIN
ARG CLASSIC_REFER_ORIGIN
ARG CLASSIC_ASSETS_ORIGIN
ARG REFREF_APP_ORIGIN=https://app.refref.test:4310
ARG REFREF_CORE_ORIGIN=https://core.refref.test:4310
ARG REFREF_AUTH_ORIGIN=https://auth.refref.test:4310
ARG REFREF_API_ORIGIN=https://api.refref.test:4310
ARG REFREF_ASSETS_ORIGIN=https://assets.refref.test:4310
ARG REFREF_REFER_ORIGIN=https://refer.refref.test:4310
ARG REFREF_PARTNER_ORIGIN=https://partner.refref.test:4310
ENV VITE_APP_URL=$REFREF_APP_ORIGIN VITE_CORE_URL=$REFREF_CORE_ORIGIN VITE_AUTH_APP_URL=$REFREF_AUTH_ORIGIN \
    VITE_API_URL=$REFREF_API_ORIGIN VITE_REFREF_API_ENDPOINT=$REFREF_API_ORIGIN VITE_ASSETS_URL=$REFREF_ASSETS_ORIGIN \
    VITE_REFER_URL=$REFREF_REFER_ORIGIN VITE_PARTNER_ORIGIN=$REFREF_PARTNER_ORIGIN \
    VITE_TRUSTED_ORIGINS=$REFREF_APP_ORIGIN,$REFREF_AUTH_ORIGIN VITE_ENABLE_PASSWORD_AUTH=true VITE_ENABLED_SOCIAL_AUTH="" \
    VITE_DISABLE_SIGN_UP=$VITE_DISABLE_SIGN_UP VITE_ENABLE_MAGIC_LINK_AUTH=false
RUN --network=none --mount=type=bind,from=admission,target=/admission,ro \
    pnpm turbo run build --filter=@refref/core... --filter=@refref/api... --filter=@refref/refer... \
      --filter=@refref/auth-app... --filter=@refref/webapp... && \
    pnpm -F @refref/assets build:release && \
    node scripts/gateway-config.mjs && \
    find apps/assets/public apps/auth/dist apps/webapp/dist -name '*.map' -delete && \
    for service in core api refer coredb; do \
      pnpm --filter "@refref/$service" deploy --offline --frozen-store --prod --ignore-scripts \
        --store-dir=/admission/store --cache-dir=/admission/store/cache "/tmp/deployed/$service" || exit 1; \
    done && node scripts/runtime-files.mjs

FROM runtime AS backend
WORKDIR /repo/apps/core
COPY --from=private-build /tmp/deployed/core /repo/apps/core
COPY --from=private-build /tmp/public-profile.json /repo/apps/core/public-profile.json
COPY --from=private-build /tmp/deployed/api /repo/apps/api
COPY --from=private-build /tmp/deployed/refer /repo/apps/refer
CMD ["node", "scripts/private.mjs"]

FROM runtime AS migrate
WORKDIR /repo/packages/coredb
COPY --from=private-build /tmp/deployed/coredb /repo/packages/coredb
CMD ["node", "scripts/migrate.mjs"]

FROM runtime AS assets
WORKDIR /repo/apps/assets
COPY --from=private-build /repo/apps/assets/package.json ./
COPY --from=private-build /repo/apps/assets/src/server.ts /repo/apps/assets/src/paths.ts ./src/
COPY --from=private-build /repo/apps/assets/public ./public/
CMD ["node", "src/server.ts"]

FROM nginx@sha256:${NGINX_SHA256} AS gateway
USER 101:101
COPY infra/nginx.conf /etc/nginx/nginx.conf
COPY --from=private-build /tmp/private-hosts.conf /etc/nginx/private-hosts.conf
COPY --from=private-build /repo/apps/webapp/dist /srv/app
COPY --from=private-build /repo/apps/auth/dist /srv/auth
COPY --from=private-build /tmp/site /srv/site
ENTRYPOINT ["nginx"]
CMD ["-g", "daemon off;"]
# Only disposable test and demo images contain the development workspace.
FROM dependencies AS runner
COPY --from=admission /tools/ /admission/tools/
RUN --network=none pnpm turbo run build --filter=@refref/core... --filter=@refref/api...

FROM dependencies AS workspace
ARG VITE_DOCS_ORIGIN
ARG VITE_COMMUNITY_URL
COPY --from=admission /tools/ /admission/tools/
ENV VITE_REFREF_API_ENDPOINT=http://localhost:3001 VITE_ENABLE_PASSWORD_AUTH=true VITE_ENABLED_SOCIAL_AUTH="" VITE_DISABLE_SIGN_UP=false VITE_ENABLE_MAGIC_LINK_AUTH=false
# Assets builds Widget and Attribution in release mode itself.
RUN --network=none pnpm turbo run build --filter='{./apps/*}' --filter='!@refref/assets' && \
    pnpm -F @refref/assets build:release

FROM nginx@sha256:${NGINX_SHA256} AS web
COPY docker/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY --from=workspace /repo/apps/webapp/dist /usr/share/nginx/html/console
COPY --from=workspace /repo/apps/auth/dist /usr/share/nginx/html/auth
