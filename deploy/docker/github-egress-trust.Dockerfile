ARG SANDBOX_IMAGE
FROM ${SANDBOX_IMAGE}
COPY egress-ca.der /tmp/mikan-egress-ca.der
RUN openssl x509 -inform DER -in /tmp/mikan-egress-ca.der -out /usr/local/share/ca-certificates/mikan-github-egress.crt \
  && rm /tmp/mikan-egress-ca.der \
  && update-ca-certificates
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt
