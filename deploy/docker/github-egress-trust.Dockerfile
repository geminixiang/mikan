ARG SANDBOX_IMAGE
FROM ${SANDBOX_IMAGE}
COPY github-egress-gh /usr/local/bin/gh
COPY github-egress.gitconfig /etc/mikan-github-egress.gitconfig
COPY egress-ca.der /tmp/mikan-egress-ca.der
RUN openssl x509 -inform DER -in /tmp/mikan-egress-ca.der -out /usr/local/share/ca-certificates/mikan-github-egress.crt \
  && rm /tmp/mikan-egress-ca.der \
  && chmod 0755 /usr/local/bin/gh \
  && update-ca-certificates \
  && git config --system --add include.path /etc/mikan-github-egress.gitconfig
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
