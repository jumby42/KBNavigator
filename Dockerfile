FROM node:24.22.3-trixie-slim@sha256:af02d57b57719b9657a45199a79264a9437940cd55b3c7b3fc99615654f124a0 AS build

ENV NODE_ENV=production
WORKDIR /app

# Install only checksum-pinned Debian packages on the pinned base.
COPY container-apt.sha256 /tmp/container-apt.sha256
RUN glibc_version='2.41-12+deb13u6' \
    && openssl_version='3.5.10-1~deb13u1' \
    && shadow_version='1:4.17.5-0+deb13u1' \
    && packages="libc6=$glibc_version libc-bin=$glibc_version libssl3t64=$openssl_version openssl-provider-legacy=$openssl_version login.defs=$shadow_version passwd=$shadow_version zlib1g=1:1.3.dfsg+really1.3.1-1+deb13u1 libzstd1=1.5.7+dfsg-1+deb13u1" \
    && apt-get -o APT::Update::Error-Mode=any update \
    && mkdir /tmp/kbn-apt && chown _apt /tmp/kbn-apt && cd /tmp/kbn-apt \
    && apt-get download $packages \
    && for spec in $packages; do name=${spec%%=*}; mv -- "$name"_*.deb "$name.deb" || exit 1; done \
    && test "$(printf '%s\n' ./*.deb | sed 's|^./||' | sort)" = "$(awk '{print $2}' /tmp/container-apt.sha256 | sort)" \
    && sha256sum --check --strict /tmp/container-apt.sha256 \
    && dpkg -i ./*.deb \
    && for spec in $packages; do test "$(dpkg-query -W -f='${Version}' "${spec%%=*}")" = "${spec#*=}" || exit 1; done \
    && cd / && rm -rf /tmp/kbn-apt /tmp/container-apt.sha256 /var/lib/apt/lists/* \
    && rm -f /var/log/apt/history.log /var/log/apt/term.log /var/log/dpkg.log /var/cache/ldconfig/aux-cache

COPY package.json package-lock.json .npmrc ./
RUN node --version && npm --version \
    && test "$(node --version)" = "v24.22.3" \
    && test "$(npm --version)" = "11.19.1" \
    && npm ci --omit=dev --ignore-scripts --no-audit \
    && rm -rf /root/.npm /tmp/node-compile-cache /usr/local/lib/node_modules/npm "/opt/yarn-v${YARN_VERSION}" \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/yarn /usr/local/bin/yarnpkg

# Copy the effective filesystem so removed build tools are absent from runtime layers.
FROM scratch
COPY --from=build / /

ENV NODE_ENV=production NODE_VERSION=24.22.3
WORKDIR /app

COPY app.js index.html LICENSE ./
COPY config.json.example ./config.json
COPY notices ./notices
COPY public ./public
COPY server ./server

RUN test -x /usr/bin/flock && mkdir -p /app/data && chown 1000:1000 /app/data

USER 1000:1000

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD ["node", "server/healthcheck.js"]

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "server/server.js", "--owner-setup-socket"]
