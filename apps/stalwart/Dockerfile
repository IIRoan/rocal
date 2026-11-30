FROM stalwartlabs/stalwart:v1.1.1@sha256:5ebdf474b237161742fe4309396af4ae8797c938e8e6eb7e2d4837332c4f9851

ARG STALWART_CLI_VERSION=1.0.14
ARG BUILD_TIMESTAMP=2026-11-30-v1.1.1

USER root

COPY scripts/install-stalwart.sh /tmp/install-stalwart.sh
# No file capabilities: the pods drop every capability and forbid privilege escalation, so the kernel would refuse to exec it.
RUN sh /tmp/install-stalwart.sh && rm /tmp/install-stalwart.sh

RUN apt-get -o Acquire::Retries=0 update \
    && apt-get -o Acquire::Retries=0 upgrade -yq \
    && apt-get install -yq --no-install-recommends curl xz-utils \
    && curl -fsSL "https://github.com/stalwartlabs/cli/releases/download/v${STALWART_CLI_VERSION}/stalwart-cli-x86_64-unknown-linux-gnu.tar.xz" \
        | tar xJ -C /tmp \
    && mv /tmp/stalwart-cli-x86_64-unknown-linux-gnu/stalwart-cli /usr/local/bin/stalwart-cli \
    && rm -rf /tmp/stalwart-cli-x86_64-unknown-linux-gnu \
    && chmod 755 /usr/local/bin/stalwart-cli \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /var/log/stalwart /etc/stalwart /usr/local/share/stalwart

COPY stalwart/plan /usr/local/share/stalwart/plan
COPY stalwart/cli-schema.json /usr/local/share/stalwart/cli-schema.json
COPY stalwart/cli-schema.latest /usr/local/share/stalwart/cli-schema.latest
COPY --chmod=755 scripts/healthcheck.sh /usr/local/bin/stalwart-healthcheck
RUN chown -R stalwart:stalwart /var/log/stalwart /etc/stalwart /usr/local/share/stalwart

# Eight jemalloc arenas match the CPU quota, not the 48 host CPUs.
RUN ln -sfn 'background_thread:true,narenas:8' /etc/malloc.conf

USER stalwart

EXPOSE 25 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD ["/usr/local/bin/stalwart-healthcheck"]

ENTRYPOINT ["/usr/local/bin/stalwart"]
