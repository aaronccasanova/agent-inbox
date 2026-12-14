# Transport TLS test fixtures

These certificates and the server private key are public, test-only credentials.
Never use them to protect a deployment. The test authority exists only to verify
Node's HTTPS trust validation through `NODE_EXTRA_CA_CERTS` in an isolated child
process. The signing key was discarded after creating the fixture certificate.
