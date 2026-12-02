# Test-only Stalwart for the Rust rewrite test environment: no frp tunnels, no outbound delivery, test secrets only.
FROM docker.io/library/node@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d AS node-runtime

FROM stalwartlabs/stalwart:v1.1.1@sha256:5ebdf474b237161742fe4309396af4ae8797c938e8e6eb7e2d4837332c4f9851

ARG STALWART_CLI_VERSION=1.0.14

USER root

COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node

COPY scripts/install-stalwart.sh /tmp/install-stalwart.sh
RUN sh /tmp/install-stalwart.sh && rm /tmp/install-stalwart.sh \
    && setcap 'cap_net_bind_service=+ep' /usr/local/bin/stalwart

RUN apt-get update \
    && apt-get install -yq --no-install-recommends curl haproxy xz-utils \
    && curl -fsSL "https://github.com/stalwartlabs/cli/releases/download/v${STALWART_CLI_VERSION}/stalwart-cli-x86_64-unknown-linux-gnu.tar.xz" \
        | tar xJ -C /tmp \
    && mv /tmp/stalwart-cli-x86_64-unknown-linux-gnu/stalwart-cli /usr/local/bin/stalwart-cli \
    && rm -rf /tmp/stalwart-cli-x86_64-unknown-linux-gnu /var/lib/apt/lists/* \
    && mkdir -p /etc/stalwart /var/lib/stalwart /usr/local/share/stalwart \
    && chown -R stalwart:stalwart /etc/stalwart /var/lib/stalwart /usr/local/share/stalwart

COPY --chown=stalwart:stalwart backend-gate.cfg /usr/local/share/stalwart/backend-gate.cfg
COPY --chown=stalwart:stalwart admin-gate.lua /usr/local/share/stalwart/admin-gate.lua
ENV STALWART_GATE_LUA_PATH=/usr/local/share/stalwart/admin-gate.lua
COPY stalwart/plan/16-provisioner-role.ndjson /usr/local/share/stalwart/16-provisioner-role.ndjson
COPY test-env/plan.ndjson /usr/local/share/stalwart/test-plan.ndjson
COPY test-env/entrypoint.sh /usr/local/bin/test-entrypoint.sh
RUN chmod 755 /usr/local/bin/test-entrypoint.sh

EXPOSE 8080 8081 8082

ENTRYPOINT ["/usr/local/bin/test-entrypoint.sh"]
